#import <Foundation/Foundation.h>
#import <ServiceManagement/ServiceManagement.h>
#include <stdbool.h>
#include <stdint.h>

// Avoid @available(...): Clang emits ___isPlatformVersionAtLeast from libclang_rt,
// which is excluded when rustc links release binaries with -nodefaultlibs.
static BOOL alook_has_sm_app_service(void) {
    NSOperatingSystemVersion minVersion = {13, 0, 0};
    return [[NSProcessInfo processInfo] isOperatingSystemAtLeastVersion:minVersion]
        && NSClassFromString(@"SMAppService") != nil;
}

int32_t alook_macos_sm_agent_status(const char *plist_name) {
    if (plist_name == NULL || plist_name[0] == '\0') return 3;
    @autoreleasepool {
        if (alook_has_sm_app_service()) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wunguarded-availability-new"
            NSString *name = [NSString stringWithUTF8String:plist_name];
            if (name == nil) return 3;
            switch ([SMAppService agentServiceWithPlistName:name].status) {
                case SMAppServiceStatusNotRegistered: return 0;
                case SMAppServiceStatusEnabled: return 1;
                case SMAppServiceStatusRequiresApproval: return 2;
                case SMAppServiceStatusNotFound: return 3;
            }
#pragma clang diagnostic pop
        }
        return -1;
    }
}

int32_t alook_macos_sm_agent_set_enabled(const char *plist_name, bool enabled) {
    if (plist_name == NULL || plist_name[0] == '\0') return -2;
    @autoreleasepool {
        if (alook_has_sm_app_service()) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wunguarded-availability-new"
            NSString *name = [NSString stringWithUTF8String:plist_name];
            if (name == nil) return -2;
            SMAppService *service = [SMAppService agentServiceWithPlistName:name];
            NSError *error = nil;
            if (enabled) {
                BOOL ok = [service registerAndReturnError:&error];
                if (service.status == SMAppServiceStatusRequiresApproval) return 1;
                return (ok || service.status == SMAppServiceStatusEnabled) ? 0 : -2;
            }
            if (service.status == SMAppServiceStatusNotRegistered
                || service.status == SMAppServiceStatusNotFound) {
                return 0;
            }
            BOOL ok = [service unregisterAndReturnError:&error];
            return (ok || service.status == SMAppServiceStatusNotRegistered) ? 0 : -2;
#pragma clang diagnostic pop
        }
        return -1;
    }
}

int32_t alook_macos_sm_open_login_items_settings(void) {
    @autoreleasepool {
        if (alook_has_sm_app_service()) {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wunguarded-availability-new"
            [SMAppService openSystemSettingsLoginItems];
#pragma clang diagnostic pop
            return 0;
        }
        return -1;
    }
}

void *alook_macos_begin_silent_boot_activity(void) {
    @autoreleasepool {
        id<NSObject> token = [[NSProcessInfo processInfo]
            beginActivityWithOptions:NSActivityUserInitiatedAllowingIdleSystemSleep
                              reason:@"Alook silent login startup"];
        return token != nil ? (void *)CFBridgingRetain(token) : NULL;
    }
}

void alook_macos_end_silent_boot_activity(void *token) {
    if (token == NULL) return;
    @autoreleasepool {
        id<NSObject> obj = CFBridgingRelease(token);
        if (obj != nil) [[NSProcessInfo processInfo] endActivity:obj];
    }
}
