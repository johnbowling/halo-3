#import <AppKit/AppKit.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
#include "shader_pack.h"
#include "xenos_spirv_abi.h"
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>
#import "update.h"

static NSString *environment(NSString *name)
{
    return NSProcessInfo.processInfo.environment[name];
}

static int show_error(NSString *detail)
{
    NSAlert *alert = [[NSAlert alloc] init];
    alert.alertStyle = NSAlertStyleCritical;
    alert.messageText = @"Halo 3 could not start";
    alert.informativeText = detail;
    [alert runModal];
    return 1;
}

static BOOL regular_file(NSString *path)
{
    BOOL is_directory = NO;
    return path.length > 0 && [NSFileManager.defaultManager fileExistsAtPath:path isDirectory:&is_directory] &&
           !is_directory;
}

static BOOL disc_valid(NSString *path)
{
    return regular_file([path stringByAppendingPathComponent:@"default.xex"]) &&
           regular_file([path stringByAppendingPathComponent:@"maps/mainmenu.map"]);
}

static BOOL disc_image(NSString *path)
{
    return [path.pathExtension.lowercaseString isEqualToString:@"iso"] && regular_file(path);
}

static BOOL cached_image_valid(NSString *path)
{
    FILE *file = fopen(path.fileSystemRepresentation, "rb");
    if (file == NULL)
        return NO;
    unsigned char header[64];
    BOOL valid = fread(header, sizeof(header), 1, file) == 1 && header[0] == 'M' && header[1] == 'Z';
    fclose(file);
    return valid;
}

static BOOL cached_pack_valid(NSString *path)
{
    FILE *file = fopen(path.fileSystemRepresentation, "rb");
    if (file == NULL)
        return NO;
    struct s_shader_pack_file_header_v3_abi6 header;
    struct stat info;
    BOOL valid = fread(&header, sizeof(header), 1, file) == 1 && fstat(fileno(file), &info) == 0 &&
                 header.base.magic == SHADER_PACK_MAGIC && header.base.version == SHADER_PACK_VERSION_XENOS &&
                 header.base.abi_version == XE_ABI_VERSION_BINDLESS &&
                 header.base.header_size == sizeof(header) && header.base.file_size == info.st_size;
    fclose(file);
    return valid;
}

static BOOL choose_again(NSString *message, NSString *detail, NSString *log_path)
{
    NSAlert *alert = [[NSAlert alloc] init];
    alert.alertStyle = NSAlertStyleWarning;
    alert.messageText = message;
    alert.informativeText = detail;
    [alert addButtonWithTitle:@"Choose Again"];
    [alert addButtonWithTitle:@"Quit"];
    if (regular_file(log_path))
        [alert addButtonWithTitle:@"Show Setup Log"];
    NSModalResponse response;
    while ((response = [alert runModal]) == NSAlertThirdButtonReturn)
        [NSWorkspace.sharedWorkspace openURL:[NSURL fileURLWithPath:log_path]];
    return response == NSAlertFirstButtonReturn;
}

static NSString *choose_disc(void)
{
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.canChooseDirectories = YES;
    panel.canChooseFiles = YES;
    panel.allowedContentTypes = @[[UTType typeWithFilenameExtension:@"iso"]];
    panel.prompt = @"Use Disc";
    panel.message = @"Choose your retail Halo 3 ISO or the extracted folder containing default.xex and the maps folder.";
    while ([panel runModal] == NSModalResponseOK) {
        NSString *path = panel.URL.path;
        if (disc_valid(path) || disc_image(path))
            return path;
        if (!choose_again(@"Choose a Halo 3 disc",
                          @"Choose your retail Halo 3 ISO or an extracted folder containing default.xex and maps/mainmenu.map.",
                          nil))
            break;
    }
    return nil;
}

static NSString *choose_odst_disc(void)
{
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.canChooseDirectories = YES;
    panel.canChooseFiles = YES;
    panel.allowedContentTypes = @[[UTType typeWithFilenameExtension:@"iso"]];
    panel.prompt = @"Add Maps";
    panel.message = @"Choose your Halo 3: ODST Disc 2 ISO or its extracted folder.";
    return [panel runModal] == NSModalResponseOK ? panel.URL.path : nil;
}

static void add_map_stamps(NSMutableArray<NSString *> *stamps, NSString *root, BOOL descend)
{
    NSFileManager *files = NSFileManager.defaultManager;
    for (NSString *name in [files contentsOfDirectoryAtPath:root error:nil]) {
        if ([name hasPrefix:@"."])
            continue;
        NSString *path = [root stringByAppendingPathComponent:name];
        BOOL directory = NO;
        if (![files fileExistsAtPath:path isDirectory:&directory])
            continue;
        if (directory && descend) {
            add_map_stamps(stamps, path, NO);
        } else if (!directory && [name.pathExtension isEqualToString:@"map"]) {
            NSDictionary *attributes = [files attributesOfItemAtPath:path error:nil];
            [stamps addObject:[NSString stringWithFormat:@"%@ %llu %.9f", path, attributes.fileSize,
                               attributes.fileModificationDate.timeIntervalSince1970]];
        }
    }
}

static NSString *dlc_stamp(NSString *root)
{
    NSMutableArray<NSString *> *stamps = [NSMutableArray array];
    add_map_stamps(stamps, root, YES);
    [stamps sortUsingSelector:@selector(compare:)];
    return [stamps componentsJoinedByString:@"\n"];
}

static BOOL publish_directory(NSString *staged, NSString *destination)
{
    unsigned flags = [NSFileManager.defaultManager fileExistsAtPath:destination] ? RENAME_SWAP : 0;
    return renameatx_np(AT_FDCWD, staged.fileSystemRepresentation, AT_FDCWD, destination.fileSystemRepresentation, flags) == 0;
}

@interface SetupProgress : NSObject
@property (nonatomic) BOOL cancelled;
- (void)cancel:(NSButton *)sender;
@end

@implementation SetupProgress
- (void)cancel:(NSButton *)sender
{
    self.cancelled = YES;
    sender.enabled = NO;
}
@end

static BOOL run_tool(NSString *path, NSArray<NSString *> *arguments, NSFileHandle *log, SetupProgress *progress)
{
    NSTask *task = [[NSTask alloc] init];
    task.executableURL = [NSURL fileURLWithPath:path];
    task.arguments = arguments;
    task.standardOutput = log;
    task.standardError = log;
    NSError *error = nil;
    if (![task launchAndReturnError:&error]) {
        [log writeData:[[error.localizedDescription stringByAppendingString:@"\n"]
                        dataUsingEncoding:NSUTF8StringEncoding]];
        return NO;
    }
    while (task.running && !progress.cancelled)
        [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.05]];
    if (task.running) {
        [task terminate];
        [task waitUntilExit];
    }
    return !progress.cancelled && task.terminationStatus == 0;
}

// The shader tool reads the new maps and any other packages in the user's DLC folder.
static BOOL stage_dlc(NSString *root, NSString *staged, NSString *source, NSString *tool,
                      NSFileHandle *log, SetupProgress *setup)
{
    NSFileManager *files = NSFileManager.defaultManager;
    if (![files createDirectoryAtPath:staged withIntermediateDirectories:NO attributes:nil error:nil])
        return NO;
    for (NSString *name in [files contentsOfDirectoryAtPath:root error:nil]) {
        if ([name hasPrefix:@"."] || [name isEqualToString:@"odst_mythic"])
            continue;
        if (![files createSymbolicLinkAtPath:[staged stringByAppendingPathComponent:name]
                        withDestinationPath:[root stringByAppendingPathComponent:name] error:nil])
            return NO;
    }
    return run_tool(tool, @[source, [staged stringByAppendingPathComponent:@"odst_mythic"]], log, setup);
}

static NSString *prepare_assets(NSString *tools, NSString *source, NSString *data, NSString *pack,
                                NSString *selection, NSString *staging, NSString *dlc, NSString *odst,
                                NSString *stamp_path, SetupProgress *setup)
{
    NSFileManager *files = NSFileManager.defaultManager;
    if ([files fileExistsAtPath:staging] && ![files removeItemAtPath:staging error:nil])
        return nil;
    NSString *log_path = [data stringByAppendingPathComponent:@"setup.log"];
    if (![files createFileAtPath:log_path contents:nil attributes:nil])
        return nil;
    NSFileHandle *log = [NSFileHandle fileHandleForWritingAtPath:log_path];
    if (log == nil)
        return nil;
    if (![files createDirectoryAtPath:staging withIntermediateDirectories:NO attributes:nil error:nil])
        return nil;

    NSPanel *panel = [[NSPanel alloc] initWithContentRect:NSMakeRect(0, 0, 440, 125)
                                               styleMask:NSWindowStyleMaskTitled
                                                 backing:NSBackingStoreBuffered defer:NO];
    panel.title = @"Preparing Halo 3";
    const BOOL importing = disc_image(source);
    NSTextField *label = [NSTextField labelWithString:importing ? @"Extracting your Halo 3 disc image…" :
                                                                @"Preparing game data and shaders…"];
    label.frame = NSMakeRect(20, 82, 400, 24);
    [panel.contentView addSubview:label];
    NSProgressIndicator *progress = [[NSProgressIndicator alloc] initWithFrame:NSMakeRect(20, 58, 400, 16)];
    progress.indeterminate = YES;
    [panel.contentView addSubview:progress];
    [progress startAnimation:nil];
    NSButton *cancel = [NSButton buttonWithTitle:@"Cancel" target:setup action:@selector(cancel:)];
    cancel.frame = NSMakeRect(330, 12, 90, 30);
    cancel.keyEquivalent = @"\e";
    [panel.contentView addSubview:cancel];
    [panel center];
    [panel makeKeyAndOrderFront:nil];

    NSString *disc = importing ? [staging stringByAppendingPathComponent:@"disc"] : source;
    BOOL ok = !importing || run_tool([tools stringByAppendingPathComponent:@"xiso"],
                                    @[@"extract", @"--progress", source, disc], log, setup);
    if (ok && !disc_valid(disc)) {
        [log writeData:[@"The disc is missing default.xex or maps/mainmenu.map.\n" dataUsingEncoding:NSUTF8StringEncoding]];
        ok = NO;
    }
    NSString *staged_dlc = [staging stringByAppendingPathComponent:@"dlc"];
    if (ok && odst) {
        label.stringValue = @"Adding the ODST Disc 2 maps…";
        ok = stage_dlc(dlc, staged_dlc, odst, [tools stringByAppendingPathComponent:@"extract-odst-dlc"], log, setup);
    }
    label.stringValue = @"Preparing game data and shaders…";
    NSString *image = [staging stringByAppendingPathComponent:@"default.pe"];
    NSString *shaders = [staging stringByAppendingPathComponent:@"shaders.pack"];
    NSString *jobs = [@(NSProcessInfo.processInfo.activeProcessorCount) stringValue];
    ok = ok && run_tool([tools stringByAppendingPathComponent:@"xex2pe"],
                        @[[disc stringByAppendingPathComponent:@"default.xex"], image], log, setup) &&
         run_tool([tools stringByAppendingPathComponent:@"shaderpack"],
                  @[@"--xenos", @"--xenos-abi", @(XE_ABI_VERSION_BINDLESS).stringValue, @"--rect-tess",
                    @"--all", @"--progress", @"--maps-dir", [disc stringByAppendingPathComponent:@"maps"],
                    @"--dlc-dir", odst ? staged_dlc : dlc,
                    @"--executable", image, @"--out", shaders, @"-j", jobs], log, setup) &&
         [files createDirectoryAtPath:pack.stringByDeletingLastPathComponent
           withIntermediateDirectories:YES attributes:nil error:nil];

    const BOOL publishing = ok;
    if (ok && importing) {
        NSString *managed = [data stringByAppendingPathComponent:@"Imported Disc"];
        ok = publish_directory(disc, managed);
        disc = managed;
    }
    if (ok && odst)
        ok = [files createDirectoryAtPath:dlc withIntermediateDirectories:YES attributes:nil error:nil] &&
             publish_directory([staged_dlc stringByAppendingPathComponent:@"odst_mythic"],
                               [dlc stringByAppendingPathComponent:@"odst_mythic"]);
    ok = ok && rename(image.fileSystemRepresentation,
                      [data stringByAppendingPathComponent:@"default.pe"].fileSystemRepresentation) == 0 &&
         rename(shaders.fileSystemRepresentation, pack.fileSystemRepresentation) == 0 &&
         [disc writeToFile:selection atomically:YES encoding:NSUTF8StringEncoding error:nil] &&
         [dlc_stamp(dlc) writeToFile:stamp_path atomically:YES encoding:NSUTF8StringEncoding error:nil];
    if (publishing && !ok)
        [log writeData:[@"Could not finish installing the prepared disc files.\n" dataUsingEncoding:NSUTF8StringEncoding]];
    [panel orderOut:nil];
    [log closeFile];
    // An interrupted publish must invalidate the cached setup on the next launch.
    if (ok || !publishing)
        [files removeItemAtPath:staging error:nil];
    return ok ? disc : nil;
}

int main(int argc, char **argv)
{
    (void)argc;
    @autoreleasepool {
        [NSApplication sharedApplication];
        [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
        NSFileManager *files = NSFileManager.defaultManager;
        NSString *support = [files URLsForDirectory:NSApplicationSupportDirectory
                                          inDomains:NSUserDomainMask].firstObject.path;
        NSString *data = environment(@"HALO3_DATA") ?: [support stringByAppendingPathComponent:@"Halo 3 macOS"];
        NSError *error = nil;
        if (![files createDirectoryAtPath:data withIntermediateDirectories:YES attributes:nil error:&error])
            return show_error(error.localizedDescription);
        NSArray<NSString *> *arguments = NSProcessInfo.processInfo.arguments;

        // Keep this descriptor open across exec so another launch cannot change the active profile or disc.
        NSString *lock_path = [data stringByAppendingPathComponent:@".halo3-app.lock"];
        int lock = open(lock_path.fileSystemRepresentation, O_CREAT | O_RDWR, 0600);
        if (lock < 0)
            return show_error([NSString stringWithUTF8String:strerror(errno)]);
        int locked = flock(lock, LOCK_EX | LOCK_NB);
        if (locked != 0 && [arguments containsObject:@"--wait-for-setup"]) {
            NSDate *deadline = [NSDate dateWithTimeIntervalSinceNow:12];
            while (locked != 0 && deadline.timeIntervalSinceNow > 0) {
                [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.1]];
                locked = flock(lock, LOCK_EX | LOCK_NB);
            }
        }
        if (locked != 0)
            return show_error(@"Halo 3 is already using this profile. Quit the other Halo 3 app and try again.");

        NSString *selection = [data stringByAppendingPathComponent:@"disc-path"];
        NSString *saved = [NSString stringWithContentsOfFile:selection encoding:NSUTF8StringEncoding error:nil];
        NSString *disc = environment(@"HALO3_DISC") ?: saved;
        NSString *external_pack = environment(@"HALO3_SHADER_PACK");
        NSString *pack = external_pack ?: [data stringByAppendingPathComponent:@"shaders/halo3_shaders_macos.pack"];
        NSString *tools = [NSBundle.mainBundle.resourcePath stringByAppendingPathComponent:@"Tools"];
        NSString *staging = [data stringByAppendingPathComponent:@".halo3-setup"];
        NSString *dlc = environment(@"HALO3_DLC") ?: [data stringByAppendingPathComponent:@"dlc"];
        NSString *odst = environment(@"HALO3_ODST_DISC");
        NSString *stamp_path = [data stringByAppendingPathComponent:@"dlc-shader-stamp"];
        NSString *cached_stamp = [NSString stringWithContentsOfFile:stamp_path encoding:NSUTF8StringEncoding error:nil] ?: @"";
        BOOL reselect = [arguments containsObject:@"--setup"];
        BOOL add_dlc = [arguments containsObject:@"--add-dlc"];
        BOOL check_update = [arguments containsObject:@"--check-updates"];
        if ((NSEvent.modifierFlags & NSEventModifierFlagOption) != 0 || [arguments containsObject:@"--game-setup"]) {
            [NSApp activateIgnoringOtherApps:YES];
            NSAlert *alert = [[NSAlert alloc] init];
            alert.messageText = @"Halo 3 Setup";
            [alert addButtonWithTitle:@"Play"];
            [alert addButtonWithTitle:@"Choose Halo 3 Disc…"];
            [alert addButtonWithTitle:@"Add ODST Disc 2…"];
            [alert addButtonWithTitle:@"Check for Updates…"];
            [alert addButtonWithTitle:@"Quit"];
            NSModalResponse choice = [alert runModal];
            reselect = choice == NSAlertSecondButtonReturn;
            add_dlc = choice == NSAlertThirdButtonReturn;
            check_update = choice == NSAlertFirstButtonReturn + 3;
            if (choice == NSAlertFirstButtonReturn + 4)
                return 0;
        }
        if (halo3_check_for_update(NSBundle.mainBundle, data, lock, check_update))
            return 0;
        if (add_dlc && !odst) {
            [NSApp activateIgnoringOtherApps:YES];
            odst = choose_odst_disc();
            if (!odst)
                return 0;
        }
        while (YES) {
            if (reselect || (!disc_valid(disc) && !disc_image(disc))) {
                [NSApp activateIgnoringOtherApps:YES];
                disc = choose_disc();
                if (disc == nil)
                    return 0;
            }
            BOOL matching = [saved isEqualToString:disc] || external_pack.length > 0;
            BOOL pack_ready = external_pack ? regular_file(pack) : cached_pack_valid(pack);
            if (!reselect && !odst && disc_valid(disc) && matching && pack_ready &&
                (external_pack || [cached_stamp isEqualToString:dlc_stamp(dlc)]) &&
                ![files fileExistsAtPath:staging] && cached_image_valid([data stringByAppendingPathComponent:@"default.pe"]))
                break;
            SetupProgress *setup = [[SetupProgress alloc] init];
            NSString *prepared = prepare_assets(tools, disc, data, pack, selection, staging, dlc, odst, stamp_path, setup);
            if (prepared) {
                disc = prepared;
                break;
            }
            if (setup.cancelled)
                return 0;
            if (odst) {
                if (!choose_again(@"Halo 3 could not add the ODST maps",
                                  @"Choose an ODST Disc 2 ISO or folder, or open the setup log for details.",
                                  [data stringByAppendingPathComponent:@"setup.log"]))
                    return 1;
                odst = choose_odst_disc();
                if (!odst)
                    return 0;
                continue;
            }
            if (!choose_again(@"Halo 3 could not prepare this disc",
                              @"Choose a retail Halo 3 disc image or folder, or open the setup log for details.",
                              [data stringByAppendingPathComponent:@"setup.log"]))
                return 1;
            reselect = YES;
        }

        NSString *config = environment(@"HALO3_CONFIG") ?: [data stringByAppendingPathComponent:@"halo3.ini"];
        if (environment(@"HALO3_CONFIG") == nil && ![files fileExistsAtPath:config]) {
            NSString *defaults = @"[display]\nresolution = native\nfps_cap = 30\n"
                                  @"draw_distance = 1\nanisotropy = 0\nshadow_resolution = 512\n";
            if (![defaults writeToFile:config atomically:YES encoding:NSUTF8StringEncoding error:&error])
                return show_error(error.localizedDescription);
        }

        setenv("HALO3_DISC", disc.fileSystemRepresentation, 1);
        setenv("HALO3_DATA", data.fileSystemRepresentation, 1);
        setenv("HALO3_SHADER_PACK", pack.fileSystemRepresentation, 1);
        setenv("HALO3_CONFIG", config.fileSystemRepresentation, 1);
        setenv("MVK_CONFIG_USE_METAL_ARGUMENT_BUFFERS", "1", 0);
        NSString *bin_dir = NSBundle.mainBundle.executablePath.stringByDeletingLastPathComponent;
        NSString *game = [bin_dir stringByAppendingPathComponent:@"halo3-game"];
        argv[0] = (char *)game.fileSystemRepresentation;
        execv(argv[0], argv);
        return show_error([NSString stringWithUTF8String:strerror(errno)]);
    }
}
