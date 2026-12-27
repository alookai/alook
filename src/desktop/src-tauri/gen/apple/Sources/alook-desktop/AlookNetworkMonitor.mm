#import "AlookNetworkMonitor.h"
#include "bindings/bindings.h"
#import <Network/Network.h>

static nw_path_monitor_t gAlookNetworkMonitor = nil;
static dispatch_queue_t gAlookNetworkQueue = nil;
static BOOL gAlookHasBaselinePath = NO;
static NSString * _Nullable gAlookLastSatisfiedFingerprint = nil;

static NSString * _Nullable alookNetworkPathFingerprint(nw_path_t path) {
    if (path == nil || nw_path_get_status(path) != nw_path_status_satisfied) {
        return nil;
    }
    BOOL wifi = nw_path_uses_interface_type(path, nw_interface_type_wifi);
    BOOL cellular = nw_path_uses_interface_type(path, nw_interface_type_cellular);
    BOOL wired = nw_path_uses_interface_type(path, nw_interface_type_wired);
    BOOL other = nw_path_uses_interface_type(path, nw_interface_type_other);
    BOOL expensive = nw_path_is_expensive(path);
    BOOL constrained = nw_path_is_constrained(path);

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

@implementation AlookNetworkMonitor

+ (void)install {
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        gAlookNetworkQueue = dispatch_queue_create("ai.alook.network-monitor", DISPATCH_QUEUE_SERIAL);
        gAlookNetworkMonitor = nw_path_monitor_create();
        nw_path_monitor_set_queue(gAlookNetworkMonitor, gAlookNetworkQueue);
        nw_path_monitor_set_update_handler(gAlookNetworkMonitor, ^(nw_path_t path) {
            NSString *fingerprint = alookNetworkPathFingerprint(path);
            if (fingerprint == nil) {
                gAlookHasBaselinePath = YES;
                gAlookLastSatisfiedFingerprint = nil;
                return;
            }
            if (!gAlookHasBaselinePath) {
                gAlookHasBaselinePath = YES;
                gAlookLastSatisfiedFingerprint = fingerprint;
                return;
            }
            if (gAlookLastSatisfiedFingerprint != nil &&
                [gAlookLastSatisfiedFingerprint isEqualToString:fingerprint]) {
                return;
            }
            gAlookLastSatisfiedFingerprint = fingerprint;
            ffi::alook_network_changed();
        });
        nw_path_monitor_start(gAlookNetworkMonitor);
    });
}

@end
