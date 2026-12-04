// port/sdk/online (host code, both hosts): automatic port forwarding for the online UDP port (lan.c's host port,
// 3074 by default). An Xbox 360 asked its router for the same thing over UPnP; without it a player behind a NAT that
// filters unsolicited traffic reads as Moderate or Strict, more of their peers fall back to the H3RL relay, and they
// are a worse host. Interface: lan.h (port_portmap_request, port_portmap_status).
//
// One background thread owns the router conversation. It tries UPnP IGD first (SSDP discovery, the device
// description, then WANIPConnection / WANPPPConnection SOAP calls) and NAT-PMP (RFC 6886) on the default gateway
// second, keeps the mapping leased (an hour, renewed at half-life) and removes it when System Link stops or the
// player turns [network] upnp off. Every step has a short timeout: the game never waits on any of it.
#include "lan.h"
#include "lan_host.h"
#include "live_host.h"
#include "../runtime/port_config.h"

typedef unsigned char u8;
typedef unsigned short u16;
typedef unsigned int u32;
typedef unsigned long long u64;

#define PM_LEASE_SECONDS 3600u
#define PM_PERMANENT_RECHECK_US (20ull * 60ull * 1000000ull)
#define PM_RETRY_SHORT_US (30ull * 1000000ull)
#define PM_RETRY_LONG_US (5ull * 60ull * 1000000ull)
#define PM_POLL_MS 500u
#define PM_HTTP_TIMEOUT_MS 3000u
#define PM_SSDP_WAIT_MS 2000u
#define PM_SSDP_SETTLE_MS 600u
#define PM_RESPONSE_LIMIT 24576
#define PM_PATH_LIMIT 256
#define PM_SERVICE_LIMIT 96
#define PM_CANDIDATE_LIMIT 4
#define PM_EXTERNAL_TRIES 8
#define PM_DESCRIPTION "Halo 3 PC"
#define SSDP_ADDRESS 0xeffffffau // 239.255.255.250
#define SSDP_PORT 1900
#define NATPMP_PORT 5351

enum { PM_METHOD_NONE, PM_METHOD_UPNP, PM_METHOD_NATPMP };

static struct {
    // shared with the game's threads (atomics)
    u32 desired_port, mapped_port, mapped_ip, thread_started;

    // the worker's own
    int method;
    u32 internal_port, internal_client, lease;
    u64 renew_us, retry_us;
    u32 failures, logged_failure;
    // UPnP: the WAN connection service's control endpoint
    u32 control_ip;
    u16 control_port;
    char control_path[PM_PATH_LIMIT];
    char service[PM_SERVICE_LIMIT];
    // NAT-PMP
    u32 gateway;
} g_pm;

static char g_response[PM_RESPONSE_LIMIT];
static char g_request[4096];

// ---- text ----

typedef struct pm_text {
    char *data;
    u32 capacity, length;
} pm_text;

static u32 length_of(const char *s)
{
    u32 n = 0;
    while (s[n] != 0)
        n++;
    return n;
}

static void text_char(pm_text *t, char c)
{
    if (t->length + 1 < t->capacity)
        t->data[t->length++] = c;
    t->data[t->length] = 0;
}

static void text_add(pm_text *t, const char *s)
{
    while (*s != 0)
        text_char(t, *s++);
}

static void text_number(pm_text *t, u32 v)
{
    char digits[10];
    int n = 0;
    do {
        digits[n++] = (char)('0' + v % 10u);
        v /= 10u;
    } while (v != 0);
    while (n > 0)
        text_char(t, digits[--n]);
}

static void text_ip(pm_text *t, u32 ip)
{
    text_number(t, ip >> 24);
    text_char(t, '.');
    text_number(t, (ip >> 16) & 0xffu);
    text_char(t, '.');
    text_number(t, (ip >> 8) & 0xffu);
    text_char(t, '.');
    text_number(t, ip & 0xffu);
}

static void pm_log(const char *a, u32 ip, u32 port, const char *b)
{
    char line[256];
    pm_text t = { line, sizeof(line), 0 };
    line[0] = 0;
    text_add(&t, "portmap: ");
    text_add(&t, a);
    if (ip != 0) {
        text_ip(&t, ip);
        if (port != 0) {
            text_char(&t, ':');
            text_number(&t, port);
        }
    } else if (port != 0) {
        text_number(&t, port);
    }
    if (b != 0)
        text_add(&t, b);
    lan_host_log(line);
}

static char lower(char c) { return c >= 'A' && c <= 'Z' ? (char)(c - 'A' + 'a') : c; }

// The first case-insensitive occurrence of needle in [from, end), or 0.
static const char *find(const char *from, const char *end, const char *needle)
{
    u32 n = length_of(needle);
    if (n == 0)
        return from;
    for (const char *p = from; p + n <= end; p++) {
        u32 i = 0;
        while (i < n && lower(p[i]) == lower(needle[i]))
            i++;
        if (i == n)
            return p;
    }
    return 0;
}

static int starts_with(const char *s, const char *prefix)
{
    while (*prefix != 0)
        if (lower(*s++) != lower(*prefix++))
            return 0;
    return 1;
}

static void copy_trimmed(char *out, u32 capacity, const char *from, const char *end)
{
    while (from < end && (*from == ' ' || *from == '\t' || *from == '\r' || *from == '\n'))
        from++;
    while (end > from && (end[-1] == ' ' || end[-1] == '\t' || end[-1] == '\r' || end[-1] == '\n'))
        end--;
    u32 n = 0;
    while (from < end && n + 1 < capacity)
        out[n++] = *from++;
    out[n] = 0;
}

// <tag>value</tag> after from, before end; 1 when found.
static int xml_value(const char *from, const char *end, const char *tag, char *out, u32 capacity, const char **after)
{
    char open[48], close[48];
    pm_text o = { open, sizeof(open), 0 }, c = { close, sizeof(close), 0 };
    open[0] = close[0] = 0;
    text_char(&o, '<');
    text_add(&o, tag);
    text_char(&o, '>');
    text_add(&c, "</");
    text_add(&c, tag);
    text_char(&c, '>');
    const char *start = find(from, end, open);
    if (start == 0)
        return 0;
    start += o.length;
    const char *stop = find(start, end, close);
    if (stop == 0)
        return 0;
    copy_trimmed(out, capacity, start, stop);
    if (after != 0)
        *after = stop + c.length;
    return 1;
}

static int parse_ip(const char *s, u32 *ip)
{
    u32 value = 0;
    for (int part = 0; part < 4; part++) {
        u32 octet = 0;
        int digits = 0;
        while (*s >= '0' && *s <= '9' && digits < 4) {
            octet = octet * 10u + (u32)(*s++ - '0');
            digits++;
        }
        if (digits == 0 || octet > 255u)
            return 0;
        value = (value << 8) | octet;
        if (part < 3 && *s++ != '.')
            return 0;
    }
    *ip = value;
    return 1;
}

static u32 parse_number(const char *s)
{
    u32 v = 0;
    while (*s == ' ')
        s++;
    while (*s >= '0' && *s <= '9')
        v = v * 10u + (u32)(*s++ - '0');
    return v;
}

// http://host[:port][/path]: the host (an IPv4 literal, or resolved), the port and the path ("/" when absent).
static int parse_url(const char *url, u32 *ip, u16 *port, char *path, u32 path_capacity)
{
    if (!starts_with(url, "http://"))
        return 0;
    const char *host = url + 7;
    const char *p = host;
    while (*p != 0 && *p != ':' && *p != '/')
        p++;
    char name[128];
    u32 n = (u32)(p - host);
    if (n == 0 || n >= sizeof(name))
        return 0;
    for (u32 i = 0; i < n; i++)
        name[i] = host[i];
    name[n] = 0;
    if (!parse_ip(name, ip) && live_host_resolve(name, ip) != 0)
        return 0;
    *port = 80;
    if (*p == ':') {
        u32 v = parse_number(++p);
        while (*p >= '0' && *p <= '9')
            p++;
        if (v == 0 || v > 65535u)
            return 0;
        *port = (u16)v;
    }
    if (path != 0) {
        pm_text t = { path, path_capacity, 0 };
        path[0] = 0;
        if (*p != '/')
            text_char(&t, '/');
        text_add(&t, p);
    }
    return 1;
}

static u64 now_us(void) { return lan_host_microseconds(); }

static int private_ipv4(u32 ip)
{
    return (ip >> 24) == 10 || (ip >> 20) == 0xac1u || (ip >> 16) == 0xc0a8u || (ip >> 22) == (0x64400000u >> 22)
        || (ip >> 24) == 0 || (ip >> 24) == 127;
}

// ---- HTTP (plain, the router's own server) ----

static int http_complete(const char *data, u32 size)
{
    const char *end = data + size;
    const char *headers_end = find(data, end, "\r\n\r\n");
    if (headers_end == 0)
        return 0;
    const char *length = find(data, headers_end, "\r\ncontent-length:");
    if (length == 0)
        return 0; // read to the close
    u32 body = parse_number(length + 17);
    return (u32)(end - (headers_end + 4)) >= body;
}

// Sends request to ip:port and reads the response into g_response; its size, or -1.
static int http_exchange(u32 ip, u16 port, const char *request, u32 request_size)
{
    live_host_socket s;
    if (live_host_tcp_open(1, &s) != LIVE_HOST_OK)
        return -1;
    u64 deadline = now_us() + PM_HTTP_TIMEOUT_MS * 1000ull;
    int rc = live_host_tcp_connect(s, ip, port);
    if (rc == LIVE_HOST_IN_PROGRESS)
        rc = live_host_tcp_wait_connect(s, PM_HTTP_TIMEOUT_MS);
    if (rc != LIVE_HOST_OK) {
        live_host_tcp_close(s);
        return -1;
    }
    u32 sent = 0;
    while (sent < request_size) {
        int n = live_host_tcp_send(s, request + sent, (int)(request_size - sent));
        if (n > 0) {
            sent += (u32)n;
            continue;
        }
        if (n != LIVE_HOST_WOULD_BLOCK || now_us() >= deadline) {
            live_host_tcp_close(s);
            return -1;
        }
        live_host_sleep_ms(5);
    }
    u32 got = 0;
    while (got + 1 < sizeof(g_response)) {
        u64 now = now_us();
        if (now >= deadline)
            break;
        u32 left_ms = (u32)((deadline - now + 999ull) / 1000ull);
        if (live_host_tcp_wait_readable(s, left_ms) <= 0)
            break;
        int n = live_host_tcp_recv(s, g_response + got, (int)(sizeof(g_response) - 1 - got));
        if (n == LIVE_HOST_WOULD_BLOCK)
            continue;
        if (n <= 0)
            break;
        got += (u32)n;
        if (http_complete(g_response, got))
            break;
    }
    live_host_tcp_close(s);
    g_response[got] = 0;
    return got > 0 ? (int)got : -1;
}

static int hex_digit(char c)
{
    return c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : c >= 'A' && c <= 'F' ? c - 'A' + 10 : -1;
}

// The status code; *body is the (de-chunked, NUL-terminated) body inside g_response.
static int http_parse(u32 size, char **body, u32 *body_size)
{
    char *end = g_response + size;
    if (size < 12 || !starts_with(g_response, "HTTP/"))
        return -1;
    const char *sp = g_response;
    while (sp < end && *sp != ' ')
        sp++;
    int status = (int)parse_number(sp);
    char *headers_end = (char *)find(g_response, end, "\r\n\r\n");
    if (headers_end == 0)
        return -1;
    char *b = headers_end + 4;
    u32 n = (u32)(end - b);
    if (find(g_response, headers_end, "transfer-encoding: chunked") != 0
        || find(g_response, headers_end, "transfer-encoding:chunked") != 0) {
        char *in = b, *out = b;
        for (;;) {
            u32 chunk = 0;
            int digits = 0, v;
            while (in < end && (v = hex_digit(*in)) >= 0) {
                chunk = (chunk << 4) | (u32)v;
                in++;
                digits++;
            }
            while (in < end && *in != '\n')
                in++;
            if (in < end)
                in++;
            if (digits == 0 || chunk == 0 || (u32)(end - in) < chunk) {
                u32 tail = chunk != 0 && digits != 0 ? (u32)(end - in) : 0; // a truncated last chunk: keep what came
                for (u32 i = 0; i < tail; i++)
                    *out++ = *in++;
                break;
            }
            for (u32 i = 0; i < chunk; i++)
                *out++ = *in++;
            if (in < end && *in == '\r')
                in++;
            if (in < end && *in == '\n')
                in++;
        }
        n = (u32)(out - b);
    }
    b[n] = 0;
    *body = b;
    *body_size = n;
    return status;
}

// ---- UPnP IGD ----

typedef struct pm_candidate {
    u32 source;
    char location[PM_PATH_LIMIT];
} pm_candidate;

static int ssdp_search(u32 gateway, pm_candidate *candidates, int capacity)
{
    static const char *const k_targets[] = {
        "urn:schemas-upnp-org:device:InternetGatewayDevice:1",
        "urn:schemas-upnp-org:device:InternetGatewayDevice:2",
        "urn:schemas-upnp-org:service:WANIPConnection:1",
        "urn:schemas-upnp-org:service:WANPPPConnection:1",
    };
    lan_host_socket s;
    if (lan_host_open(0, &s) != LAN_HOST_OK)
        return 0;
    for (u32 i = 0; i < sizeof(k_targets) / sizeof(k_targets[0]); i++) {
        char m[256];
        pm_text t = { m, sizeof(m), 0 };
        m[0] = 0;
        text_add(&t, "M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: \"ssdp:discover\"\r\nMX: 2\r\nST: ");
        text_add(&t, k_targets[i]);
        text_add(&t, "\r\n\r\n");
        lan_host_send(s, m, t.length, SSDP_ADDRESS, SSDP_PORT);
        // a unicast search to the router too: reaches it when the multicast leaves by another interface (a VPN)
        if (gateway != 0)
            lan_host_send(s, m, t.length, gateway, SSDP_PORT);
    }
    int count = 0;
    u64 start = now_us(), deadline = start + PM_SSDP_WAIT_MS * 1000ull;
    while (count < capacity) {
        u64 now = now_us();
        if (now >= deadline)
            break;
        int ready = lan_host_wait_readable(s, (u32)((deadline - now + 999ull) / 1000ull));
        if (ready <= 0)
            break;
        static char reply[2048];
        u32 from;
        u16 from_port;
        int n = lan_host_receive(s, reply, sizeof(reply) - 1, &from, &from_port);
        if (n <= 0)
            continue;
        reply[n] = 0;
        const char *end = reply + n;
        const char *location = find(reply, end, "\nlocation:");
        if (location == 0)
            continue;
        location += 10;
        const char *eol = location;
        while (eol < end && *eol != '\r' && *eol != '\n')
            eol++;
        char url[PM_PATH_LIMIT];
        copy_trimmed(url, sizeof(url), location, eol);
        int duplicate = 0;
        for (int i = 0; i < count; i++) {
            const char *a = candidates[i].location, *b = url;
            while (*a != 0 && *a == *b)
                a++, b++;
            if (*a == *b)
                duplicate = 1;
        }
        if (duplicate || url[0] == 0)
            continue;
        pm_candidate *c = &candidates[count++];
        c->source = from;
        copy_trimmed(c->location, sizeof(c->location), url, url + length_of(url));
        // once the router answered, stop waiting for slower devices soon
        u64 settle = now_us() + PM_SSDP_SETTLE_MS * 1000ull;
        if (from == gateway && settle < deadline)
            deadline = settle;
    }
    lan_host_close(s);
    // the default gateway's own answer first
    for (int i = 1; i < count; i++)
        if (candidates[i].source == gateway) {
            pm_candidate first = candidates[0];
            candidates[0] = candidates[i];
            candidates[i] = first;
            break;
        }
    return count;
}

// The device description at location: the best WAN connection service and its control URL.
static int igd_describe(const char *location)
{
    u32 ip;
    u16 port;
    char path[PM_PATH_LIMIT];
    if (!parse_url(location, &ip, &port, path, sizeof(path)))
        return 0;
    pm_text t = { g_request, sizeof(g_request), 0 };
    g_request[0] = 0;
    text_add(&t, "GET ");
    text_add(&t, path);
    text_add(&t, " HTTP/1.1\r\nHost: ");
    text_ip(&t, ip);
    text_char(&t, ':');
    text_number(&t, port);
    text_add(&t, "\r\nConnection: close\r\nUser-Agent: Halo3PC UPnP/1.1\r\n\r\n");
    int size = http_exchange(ip, port, g_request, t.length);
    char *body;
    u32 body_size;
    if (size <= 0 || http_parse((u32)size, &body, &body_size) != 200)
        return 0;
    const char *end = body + body_size;

    // URLBase (UPnP 1.0) resolves relative control URLs; otherwise the description's own host
    u32 base_ip = ip;
    u16 base_port = port;
    char base[PM_PATH_LIMIT];
    if (xml_value(body, end, "URLBase", base, sizeof(base), 0)) {
        u32 bip;
        u16 bport;
        if (parse_url(base, &bip, &bport, 0, 0)) {
            base_ip = bip;
            base_port = bport;
        }
    }

    int best_rank = 0;
    char best_service[PM_SERVICE_LIMIT], best_control[PM_PATH_LIMIT];
    const char *p = body;
    for (;;) {
        char service[PM_SERVICE_LIMIT];
        const char *after;
        if (!xml_value(p, end, "serviceType", service, sizeof(service), &after))
            break;
        p = after;
        int rank = find(service, service + length_of(service), "WANIPConnection:2") ? 3
            : find(service, service + length_of(service), "WANIPConnection:1")       ? 2
            : find(service, service + length_of(service), "WANPPPConnection:1")      ? 1
                                                                                     : 0;
        if (rank <= best_rank)
            continue;
        // its controlURL, before the next service
        const char *next = find(p, end, "<serviceType>");
        char control[PM_PATH_LIMIT];
        if (!xml_value(p, next != 0 ? next : end, "controlURL", control, sizeof(control), 0) || control[0] == 0)
            continue;
        best_rank = rank;
        copy_trimmed(best_service, sizeof(best_service), service, service + length_of(service));
        copy_trimmed(best_control, sizeof(best_control), control, control + length_of(control));
    }
    if (best_rank == 0)
        return 0;
    if (starts_with(best_control, "http://")) {
        if (!parse_url(best_control, &g_pm.control_ip, &g_pm.control_port, g_pm.control_path,
                sizeof(g_pm.control_path)))
            return 0;
    } else {
        g_pm.control_ip = base_ip;
        g_pm.control_port = base_port;
        pm_text c = { g_pm.control_path, sizeof(g_pm.control_path), 0 };
        g_pm.control_path[0] = 0;
        if (best_control[0] != '/')
            text_char(&c, '/');
        text_add(&c, best_control);
    }
    copy_trimmed(g_pm.service, sizeof(g_pm.service), best_service, best_service + length_of(best_service));
    return 1;
}

// A SOAP action on the WAN connection service: the HTTP status (200: done); *upnp_error: the UPnPError code of a
// failure; *body: the response body (g_response).
static int soap(const char *action, const char *arguments, int *upnp_error, char **body, u32 *body_size)
{
    char envelope[1536];
    pm_text e = { envelope, sizeof(envelope), 0 };
    envelope[0] = 0;
    text_add(&e, "<?xml version=\"1.0\"?>\r\n<s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\" "
                 "s:encodingStyle=\"http://schemas.xmlsoap.org/soap/encoding/\"><s:Body><u:");
    text_add(&e, action);
    text_add(&e, " xmlns:u=\"");
    text_add(&e, g_pm.service);
    text_add(&e, "\">");
    text_add(&e, arguments);
    text_add(&e, "</u:");
    text_add(&e, action);
    text_add(&e, "></s:Body></s:Envelope>\r\n");

    pm_text t = { g_request, sizeof(g_request), 0 };
    g_request[0] = 0;
    text_add(&t, "POST ");
    text_add(&t, g_pm.control_path);
    text_add(&t, " HTTP/1.1\r\nHost: ");
    text_ip(&t, g_pm.control_ip);
    text_char(&t, ':');
    text_number(&t, g_pm.control_port);
    text_add(&t, "\r\nContent-Type: text/xml; charset=\"utf-8\"\r\nContent-Length: ");
    text_number(&t, e.length);
    text_add(&t, "\r\nSOAPAction: \"");
    text_add(&t, g_pm.service);
    text_char(&t, '#');
    text_add(&t, action);
    text_add(&t, "\"\r\nConnection: close\r\nUser-Agent: Halo3PC UPnP/1.1\r\n\r\n");
    text_add(&t, envelope);
    if (t.length + 1 >= sizeof(g_request))
        return -1;

    *upnp_error = 0;
    int size = http_exchange(g_pm.control_ip, g_pm.control_port, g_request, t.length);
    char *b;
    u32 n;
    if (size <= 0)
        return -1;
    int status = http_parse((u32)size, &b, &n);
    if (status < 0)
        return -1;
    if (status != 200) {
        char code[16];
        if (xml_value(b, b + n, "errorCode", code, sizeof(code), 0))
            *upnp_error = (int)parse_number(code);
    }
    if (body != 0) {
        *body = b;
        *body_size = n;
    }
    return status;
}

static int upnp_external_ip(u32 *ip)
{
    int error;
    char *body;
    u32 n;
    if (soap("GetExternalIPAddress", "", &error, &body, &n) != 200)
        return 0;
    char value[32];
    *ip = 0;
    if (xml_value(body, body + n, "NewExternalIPAddress", value, sizeof(value), 0))
        parse_ip(value, ip);
    return 1;
}

static void mapping_arguments(pm_text *t, u32 external_port)
{
    text_add(t, "<NewRemoteHost></NewRemoteHost><NewExternalPort>");
    text_number(t, external_port);
    text_add(t, "</NewExternalPort><NewProtocol>UDP</NewProtocol>");
}

// Whether the router's entry for external_port forwards to this console's port.
static int upnp_entry_is_ours(u32 external_port)
{
    char arguments[256];
    pm_text a = { arguments, sizeof(arguments), 0 };
    arguments[0] = 0;
    mapping_arguments(&a, external_port);
    int error;
    char *body;
    u32 n;
    if (soap("GetSpecificPortMappingEntry", arguments, &error, &body, &n) != 200)
        return 0;
    char client[32], internal[16];
    u32 client_ip = 0;
    if (!xml_value(body, body + n, "NewInternalClient", client, sizeof(client), 0) || !parse_ip(client, &client_ip)
        || !xml_value(body, body + n, "NewInternalPort", internal, sizeof(internal), 0))
        return 0;
    return client_ip == g_pm.internal_client && parse_number(internal) == g_pm.internal_port;
}

static int upnp_add(u32 external_port, u32 lease, int *error)
{
    char arguments[640];
    pm_text a = { arguments, sizeof(arguments), 0 };
    arguments[0] = 0;
    mapping_arguments(&a, external_port);
    text_add(&a, "<NewInternalPort>");
    text_number(&a, g_pm.internal_port);
    text_add(&a, "</NewInternalPort><NewInternalClient>");
    text_ip(&a, g_pm.internal_client);
    text_add(&a, "</NewInternalClient><NewEnabled>1</NewEnabled><NewPortMappingDescription>" PM_DESCRIPTION
                 "</NewPortMappingDescription><NewLeaseDuration>");
    text_number(&a, lease);
    text_add(&a, "</NewLeaseDuration>");
    return soap("AddPortMapping", arguments, error, 0, 0) == 200;
}

static void upnp_delete(u32 external_port)
{
    char arguments[256];
    pm_text a = { arguments, sizeof(arguments), 0 };
    arguments[0] = 0;
    mapping_arguments(&a, external_port);
    int error;
    soap("DeletePortMapping", arguments, &error, 0, 0);
}

// This console's address on the router's subnet: the client the mapping forwards to.
static u32 internal_client_for(u32 router)
{
    lan_host_interface interfaces[16];
    int count = lan_host_interfaces(interfaces, 16);
    for (int i = 0; i < count; i++)
        if (router != 0 && (interfaces[i].address & interfaces[i].netmask) == (router & interfaces[i].netmask))
            return interfaces[i].address;
    return count > 0 ? interfaces[0].address : 0;
}

static int upnp_map(u32 internal_port, int rediscover, u32 *external_port, u32 *external_ip)
{
    if (rediscover || g_pm.method != PM_METHOD_UPNP) {
        pm_candidate candidates[PM_CANDIDATE_LIMIT];
        int count = ssdp_search(g_pm.gateway, candidates, PM_CANDIDATE_LIMIT);
        int found = 0;
        for (int i = 0; i < count && !found; i++) {
            u32 ip = 0;
            if (igd_describe(candidates[i].location) && upnp_external_ip(&ip) && ip != 0) {
                found = 1;
                g_pm.internal_client = internal_client_for(g_pm.control_ip);
            }
        }
        if (!found)
            return 0;
    }
    if (g_pm.internal_client == 0)
        return 0;
    u32 ip = 0;
    if (!upnp_external_ip(&ip))
        return 0;
    // a renewal asks for the external port and lease it holds; a first mapping starts at the internal port
    u32 held = __atomic_load_n(&g_pm.mapped_port, __ATOMIC_ACQUIRE);
    int renewing = held != 0 && g_pm.internal_port == internal_port;
    g_pm.internal_port = internal_port;
    u32 lease = renewing ? g_pm.lease : PM_LEASE_SECONDS;
    for (u32 attempt = 0; attempt < PM_EXTERNAL_TRIES; attempt++) {
        u32 port = renewing ? (attempt == 0 ? held : internal_port + attempt - 1) : internal_port + attempt;
        if (port > 65535u)
            break;
        int error = 0;
        if (upnp_add(port, lease, &error)) {
            *external_port = port;
            *external_ip = ip;
            g_pm.lease = lease;
            return 1;
        }
        if (error == 725 && lease != 0) { // OnlyPermanentLeasesSupported
            lease = 0;
            attempt--;
            continue;
        }
        if (error == 718 && upnp_entry_is_ours(port)) { // ConflictInMappingEntry with our own earlier mapping
            *external_port = port;
            *external_ip = ip;
            g_pm.lease = lease;
            return 1;
        }
        if (error == 724) // SamePortValuesRequired: no other external port will do
            break;
        if (error != 718)
            return 0; // refused for another reason (UPnP off for this client, a bad request): another port will not help
    }
    return 0;
}

// ---- NAT-PMP ----

static int natpmp_exchange(const u8 *request, u32 request_size, u8 *reply, u32 reply_size, u8 opcode)
{
    if (g_pm.gateway == 0)
        return 0;
    lan_host_socket s;
    if (lan_host_open(0, &s) != LAN_HOST_OK)
        return 0;
    int ok = 0;
    u32 wait_ms = 250;
    for (int attempt = 0; attempt < 3 && !ok; attempt++, wait_ms *= 2) {
        lan_host_send(s, request, request_size, g_pm.gateway, NATPMP_PORT);
        u64 deadline = now_us() + wait_ms * 1000ull;
        while (!ok) {
            u64 now = now_us();
            if (now >= deadline)
                break;
            if (lan_host_wait_readable(s, (u32)((deadline - now + 999ull) / 1000ull)) <= 0)
                break;
            u8 buffer[64];
            u32 from;
            u16 from_port;
            int n = lan_host_receive(s, buffer, sizeof(buffer), &from, &from_port);
            if (n < (int)reply_size || from != g_pm.gateway || from_port != NATPMP_PORT || buffer[0] != 0
                || buffer[1] != (u8)(128 + opcode))
                continue;
            for (u32 i = 0; i < reply_size; i++)
                reply[i] = buffer[i];
            ok = 1;
        }
    }
    lan_host_close(s);
    return ok;
}

static int natpmp_request_mapping(u32 internal_port, u32 suggested_port, u32 lifetime, u32 *external_port)
{
    u8 request[12] = { 0, 1, 0, 0, (u8)(internal_port >> 8), (u8)internal_port, (u8)(suggested_port >> 8),
        (u8)suggested_port, (u8)(lifetime >> 24), (u8)(lifetime >> 16), (u8)(lifetime >> 8), (u8)lifetime };
    u8 reply[16];
    if (!natpmp_exchange(request, sizeof(request), reply, sizeof(reply), 1))
        return 0;
    if (((u32)reply[2] << 8 | reply[3]) != 0)
        return 0;
    if (external_port != 0)
        *external_port = (u32)reply[10] << 8 | reply[11];
    return 1;
}

static int natpmp_map(u32 internal_port, u32 *external_port, u32 *external_ip)
{
    u8 request[2] = { 0, 0 };
    u8 reply[12];
    if (!natpmp_exchange(request, sizeof(request), reply, sizeof(reply), 0) || ((u32)reply[2] << 8 | reply[3]) != 0)
        return 0;
    u32 ip = (u32)reply[8] << 24 | (u32)reply[9] << 16 | (u32)reply[10] << 8 | reply[11];
    u32 port = 0;
    if (!natpmp_request_mapping(internal_port, internal_port, PM_LEASE_SECONDS, &port) || port == 0)
        return 0;
    g_pm.internal_port = internal_port;
    g_pm.lease = PM_LEASE_SECONDS;
    *external_port = port;
    *external_ip = ip;
    return 1;
}

// ---- the worker ----

static void set_mapped(u32 port, u32 ip)
{
    __atomic_store_n(&g_pm.mapped_ip, ip, __ATOMIC_RELEASE);
    __atomic_store_n(&g_pm.mapped_port, port, __ATOMIC_RELEASE);
}

static void unmap(void)
{
    u32 port = __atomic_load_n(&g_pm.mapped_port, __ATOMIC_ACQUIRE);
    if (port == 0)
        return;
    set_mapped(0, 0);
    if (g_pm.method == PM_METHOD_UPNP)
        upnp_delete(port);
    else if (g_pm.method == PM_METHOD_NATPMP)
        natpmp_request_mapping(g_pm.internal_port, 0, 0, 0);
    pm_log("removed the router's forward of external port ", 0, port, 0);
}

static int map(u32 internal_port)
{
    u32 gateway = 0;
    if (lan_host_default_gateway(&gateway) != 0)
        gateway = 0;
    int rediscover = gateway != g_pm.gateway || g_pm.failures != 0;
    g_pm.gateway = gateway;

    u32 previous = __atomic_load_n(&g_pm.mapped_port, __ATOMIC_ACQUIRE);
    u32 external_port = 0, external_ip = 0;
    int method = PM_METHOD_NONE;
    // the method that worked last time first
    if (g_pm.method == PM_METHOD_NATPMP && !rediscover && natpmp_map(internal_port, &external_port, &external_ip))
        method = PM_METHOD_NATPMP;
    else if (upnp_map(internal_port, rediscover, &external_port, &external_ip))
        method = PM_METHOD_UPNP;
    else {
        if (g_pm.gateway != 0)
            g_pm.internal_client = internal_client_for(g_pm.gateway);
        if (natpmp_map(internal_port, &external_port, &external_ip))
            method = PM_METHOD_NATPMP;
    }
    if (method == PM_METHOD_NONE)
        return 0;
    g_pm.method = method;
    set_mapped(external_port, external_ip);
    if (previous != external_port || g_pm.logged_failure) {
        char line[256];
        pm_text t = { line, sizeof(line), 0 };
        line[0] = 0;
        text_add(&t, method == PM_METHOD_UPNP ? "UPnP: " : "NAT-PMP: ");
        text_add(&t, "the router forwards UDP ");
        text_ip(&t, external_ip);
        text_char(&t, ':');
        text_number(&t, external_port);
        text_add(&t, " to ");
        text_ip(&t, g_pm.internal_client);
        text_char(&t, ':');
        text_number(&t, internal_port);
        if (g_pm.lease == 0)
            text_add(&t, " (permanent lease)");
        pm_log(line, 0, 0, 0);
        if (private_ipv4(external_ip))
            pm_log("the router's own WAN address ", external_ip, 0,
                " is private (double NAT or carrier-grade NAT): the forward does not reach the Internet");
    }
    g_pm.logged_failure = 0;
    return 1;
}

static void portmap_thread(void *unused)
{
    (void)unused;
    for (;;) {
        live_host_sleep_ms(PM_POLL_MS);
        u32 want = __atomic_load_n(&g_pm.desired_port, __ATOMIC_ACQUIRE);
        int enabled = port_config_upnp();
        u32 mapped = __atomic_load_n(&g_pm.mapped_port, __ATOMIC_ACQUIRE);
        if (want == 0 || !enabled) {
            unmap();
            g_pm.retry_us = 0;
            g_pm.failures = 0;
            continue;
        }
        u64 now = now_us();
        if (mapped != 0 && g_pm.internal_port == want && now < g_pm.renew_us)
            continue;
        if (now < g_pm.retry_us)
            continue;
        if (mapped != 0 && g_pm.internal_port != want)
            unmap();
        if (map(want)) {
            g_pm.failures = 0;
            g_pm.renew_us = now_us() + (g_pm.lease != 0 ? g_pm.lease * 500000ull : PM_PERMANENT_RECHECK_US);
            continue;
        }
        set_mapped(0, 0);
        g_pm.failures++;
        g_pm.retry_us = now_us() + (g_pm.failures < 3 ? PM_RETRY_SHORT_US : PM_RETRY_LONG_US);
        if (!g_pm.logged_failure) {
            g_pm.logged_failure = 1;
            pm_log("no UPnP or NAT-PMP router answered (gateway ", g_pm.gateway, 0,
                "); peers may need the relay. Forward UDP on the router by hand, or turn on UPnP there");
        }
    }
}

void port_portmap_request(unsigned short internal_port)
{
    __atomic_store_n(&g_pm.desired_port, (u32)internal_port, __ATOMIC_RELEASE);
    if (internal_port != 0 && __atomic_exchange_n(&g_pm.thread_started, 1u, __ATOMIC_ACQ_REL) == 0u) {
        if (live_host_thread_start(portmap_thread, 0) != 0) {
            __atomic_store_n(&g_pm.thread_started, 0u, __ATOMIC_RELEASE);
            pm_log("cannot start its thread; no automatic port forwarding", 0, 0, 0);
        }
    }
}

PORT_MS_ABI int port_portmap_status(unsigned int *external_ip, unsigned short *external_port)
{
    u32 port = __atomic_load_n(&g_pm.mapped_port, __ATOMIC_ACQUIRE);
    if (port == 0)
        return 0;
    if (external_ip != 0)
        *external_ip = __atomic_load_n(&g_pm.mapped_ip, __ATOMIC_ACQUIRE);
    if (external_port != 0)
        *external_port = (unsigned short)port;
    return 1;
}
