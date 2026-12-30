#import <Foundation/Foundation.h>
#import <Network/Network.h>

typedef void (*alook_network_changed_callback_t)(void);

static nw_path_monitor_t gAlookDesktopNetworkMonitor = nil;
static BOOL gAlookDesktopHasBaselinePath = NO;
static NSString *gAlookDesktopLastSatisfiedFingerprint = nil;
static BOOL gAlookDesktopMonitorStopped = YES;
static alook_network_changed_callback_t gAlookDesktopCallback = NULL;

static NSString *alookDesktopNetworkPathFingerprint(nw_path_t path) {
    if (path == nil || nw_path_get_status(path) != nw_path_status_satisfied) {
        return nil;
    }
    BOOL wifi = nw_path_uses_interface_type(path, nw_interface_type_wifi);
    BOOL cellular = nw_path_uses_interface_type(path, nw_interface_type_cellular);
    BOOL wired = nw_path_uses_interface_type(path, nw_interface_type_wired);
    BOOL other = nw_path_uses_interface_type(path, nw_interface_type_other);
    BOOL expensive = nw_path_is_expensive(path);
    BOOL constrained = NO;
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wunguarded-availability-new"
    if ([[NSProcessInfo processInfo]
            isOperatingSystemAtLeastVersion:(NSOperatingSystemVersion){10, 15, 0}]) {
        constrained = nw_path_is_constrained(path);
    }
#pragma clang diagnostic pop

    NSMutableArray<NSString *> *interfaces = [NSMutableArray array];
    nw_path_enumerate_interfaces(path, ^bool(nw_interface_t interface) {
        const char *name = nw_interface_get_name(interface);
        nw_interface_type_t type = nw_interface_get_type(interface);
        if (name != NULL) {
            [interfaces addObject:[NSString stringWithFormat:@"%d:%s", (int)type, name]];
        }
        return true;
    });
    [interfaces sortUsingSelector:@selector(compare:)];

    return [NSString stringWithFormat:@"s1|w%d|c%d|e%d|o%d|x%d|k%d|%@",
        wifi ? 1 : 0,
        cellular ? 1 : 0,
        wired ? 1 : 0,
        other ? 1 : 0,
        expensive ? 1 : 0,
        constrained ? 1 : 0,
        [interfaces componentsJoinedByString:@","]];
}

static dispatch_queue_t alookDesktopNetworkQueue(void) {
    static dispatch_once_t queueOnce;
    static dispatch_queue_t queue = nil;
    dispatch_once(&queueOnce, ^{
        queue = dispatch_queue_create("ai.alook.desktop.network-monitor", DISPATCH_QUEUE_SERIAL);
    });
    return queue;
}

void alook_macos_network_monitor_start(alook_network_changed_callback_t callback) {
    if (callback == NULL) {
        return;
    }
    dispatch_queue_t queue = alookDesktopNetworkQueue();
    dispatch_sync(queue, ^{
        if (gAlookDesktopNetworkMonitor != nil) {
            return;
        }
        gAlookDesktopCallback = callback;
        gAlookDesktopHasBaselinePath = NO;
        gAlookDesktopLastSatisfiedFingerprint = nil;
        gAlookDesktopMonitorStopped = NO;

        nw_path_monitor_t monitor = nw_path_monitor_create();
        gAlookDesktopNetworkMonitor = monitor;
        nw_path_monitor_set_queue(monitor, queue);
        nw_path_monitor_set_update_handler(monitor, ^(nw_path_t path) {
            @autoreleasepool {
                if (gAlookDesktopMonitorStopped || gAlookDesktopNetworkMonitor != monitor) {
                    return;
                }
                NSString *fingerprint = alookDesktopNetworkPathFingerprint(path);
                if (fingerprint == nil) {
                    gAlookDesktopHasBaselinePath = YES;
                    gAlookDesktopLastSatisfiedFingerprint = nil;
                    return;
                }
                if (!gAlookDesktopHasBaselinePath) {
                    gAlookDesktopHasBaselinePath = YES;
                    gAlookDesktopLastSatisfiedFingerprint = fingerprint;
                    return;
                }
                if (gAlookDesktopLastSatisfiedFingerprint != nil &&
                    [gAlookDesktopLastSatisfiedFingerprint isEqualToString:fingerprint]) {
                    return;
                }
                gAlookDesktopLastSatisfiedFingerprint = fingerprint;
                alook_network_changed_callback_t cb = gAlookDesktopCallback;
                if (cb != NULL) {
                    cb();
                }
            }
        });
        nw_path_monitor_start(monitor);
    });
}

void alook_macos_network_monitor_stop(void) {
    dispatch_queue_t queue = alookDesktopNetworkQueue();
    dispatch_sync(queue, ^{
        gAlookDesktopMonitorStopped = YES;
        gAlookDesktopCallback = NULL;
        gAlookDesktopHasBaselinePath = NO;
        gAlookDesktopLastSatisfiedFingerprint = nil;
        nw_path_monitor_t monitor = gAlookDesktopNetworkMonitor;
        gAlookDesktopNetworkMonitor = nil;
        if (monitor != nil) {
            nw_path_monitor_cancel(monitor);
        }
    });
}
