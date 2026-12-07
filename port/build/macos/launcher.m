#import <AppKit/AppKit.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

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

static BOOL disc_valid(NSString *path)
{
    if (path.length == 0)
        return NO;
    NSFileManager *files = NSFileManager.defaultManager;
    BOOL is_directory = NO;
    return [files fileExistsAtPath:[path stringByAppendingPathComponent:@"default.xex"]] &&
           [files fileExistsAtPath:[path stringByAppendingPathComponent:@"maps"] isDirectory:&is_directory] &&
           is_directory;
}

static NSString *choose_disc(void)
{
    NSOpenPanel *panel = [NSOpenPanel openPanel];
    panel.canChooseDirectories = YES;
    panel.canChooseFiles = NO;
    panel.prompt = @"Use Folder";
    panel.message = @"Choose your extracted Halo 3 disc folder. It contains default.xex and the maps folder.";
    return [panel runModal] == NSModalResponseOK ? panel.URL.path : nil;
}

static BOOL run_tool(NSString *path, NSArray<NSString *> *arguments, NSFileHandle *log)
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
    while (task.running)
        [NSRunLoop.currentRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.05]];
    return task.terminationStatus == 0;
}

static BOOL prepare_assets(NSString *tools, NSString *disc, NSString *data, NSString *pack)
{
    NSFileManager *files = NSFileManager.defaultManager;
    NSString *log_path = [data stringByAppendingPathComponent:@"setup.log"];
    if (![files createFileAtPath:log_path contents:nil attributes:nil])
        return NO;
    NSFileHandle *log = [NSFileHandle fileHandleForWritingAtPath:log_path];
    if (log == nil)
        return NO;
    NSString *staging = [data stringByAppendingPathComponent:NSUUID.UUID.UUIDString];
    if (![files createDirectoryAtPath:staging withIntermediateDirectories:NO attributes:nil error:nil])
        return NO;

    NSPanel *panel = [[NSPanel alloc] initWithContentRect:NSMakeRect(0, 0, 390, 92)
                                               styleMask:NSWindowStyleMaskTitled
                                                 backing:NSBackingStoreBuffered defer:NO];
    panel.title = @"Preparing Halo 3";
    NSTextField *label = [NSTextField labelWithString:@"Preparing game data and shaders from your disc folder…"];
    label.frame = NSMakeRect(20, 48, 350, 24);
    [panel.contentView addSubview:label];
    NSProgressIndicator *progress = [[NSProgressIndicator alloc] initWithFrame:NSMakeRect(20, 22, 350, 16)];
    progress.indeterminate = YES;
    [panel.contentView addSubview:progress];
    [progress startAnimation:nil];
    [panel center];
    [panel orderFront:nil];

    NSString *image = [staging stringByAppendingPathComponent:@"default.pe"];
    NSString *shaders = [staging stringByAppendingPathComponent:@"shaders.pack"];
    NSString *jobs = [@(NSProcessInfo.processInfo.activeProcessorCount) stringValue];
    BOOL ok = run_tool([tools stringByAppendingPathComponent:@"xex2pe"],
                       @[[disc stringByAppendingPathComponent:@"default.xex"], image], log) &&
              run_tool([tools stringByAppendingPathComponent:@"shaderpack"],
                       @[@"--xenos", @"--xenos-abi", @"6", @"--rect-tess", @"--all", @"--progress",
                         @"--maps-dir", [disc stringByAppendingPathComponent:@"maps"], @"--executable", image,
                         @"--out", shaders, @"-j", jobs], log) &&
              [files createDirectoryAtPath:pack.stringByDeletingLastPathComponent
                withIntermediateDirectories:YES attributes:nil error:nil] &&
              rename(image.fileSystemRepresentation,
                     [data stringByAppendingPathComponent:@"default.pe"].fileSystemRepresentation) == 0 &&
              rename(shaders.fileSystemRepresentation, pack.fileSystemRepresentation) == 0;
    [panel orderOut:nil];
    [log closeFile];
    [files removeItemAtPath:staging error:nil];
    return ok;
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

        NSString *selection = [data stringByAppendingPathComponent:@"disc-path"];
        NSString *saved = [NSString stringWithContentsOfFile:selection encoding:NSUTF8StringEncoding error:nil];
        NSString *disc = environment(@"HALO3_DISC") ?: saved;
        if (!disc_valid(disc)) {
            [NSApp activateIgnoringOtherApps:YES];
            disc = choose_disc();
            if (disc == nil)
                return 0;
            if (!disc_valid(disc))
                return show_error(@"The chosen folder must contain default.xex and the maps folder.");
        }

        NSString *external_pack = environment(@"HALO3_SHADER_PACK");
        NSString *pack = external_pack ?: [data stringByAppendingPathComponent:@"shaders/halo3_shaders_macos.pack"];
        NSString *tools = [NSBundle.mainBundle.resourcePath stringByAppendingPathComponent:@"Tools"];
        BOOL matching = [saved isEqualToString:disc] || external_pack.length > 0;
        BOOL prepared = matching && [files fileExistsAtPath:pack] &&
                        [files fileExistsAtPath:[data stringByAppendingPathComponent:@"default.pe"]];
        if (!prepared) {
            if (!prepare_assets(tools, disc, data, pack))
                return show_error([NSString stringWithFormat:@"Preparing game data failed. See %@/setup.log.", data]);
            if (![disc writeToFile:selection atomically:YES encoding:NSUTF8StringEncoding error:&error])
                return show_error(error.localizedDescription);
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
        NSString *game = [bin_dir stringByAppendingPathComponent:@"halo3-arm64"];
        argv[0] = (char *)game.fileSystemRepresentation;
        execv(argv[0], argv);
        return show_error([NSString stringWithUTF8String:strerror(errno)]);
    }
}
