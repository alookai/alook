#include "bindings/bindings.h"
#import <AuthenticationServices/AuthenticationServices.h>
#import <UIKit/UIKit.h>
#import <objc/runtime.h>

static void alookForwardURLToRust(NSURL *url) {
    NSString *absolute = url.absoluteString;
    if (absolute.length == 0) return;
    NSData *utf8 = [absolute dataUsingEncoding:NSUTF8StringEncoding];
    if (utf8.length == 0) return;
    ffi::alook_native_oauth_intake_url(
        reinterpret_cast<const unsigned char *>(utf8.bytes),
        static_cast<unsigned long>(utf8.length)
    );
}

static void alookNotifySessionCancelledToRust(NSString *attemptId) {
    if (attemptId.length == 0) return;
    NSData *utf8 = [attemptId dataUsingEncoding:NSUTF8StringEncoding];
    if (utf8.length == 0) return;
    ffi::alook_native_oauth_session_cancelled(
        reinterpret_cast<const unsigned char *>(utf8.bytes),
        static_cast<unsigned long>(utf8.length)
    );
}

static UIWindow *alookPresentationAnchorWindow(void) {
    UIWindow *fallback = nil;
    for (UIScene *scene in UIApplication.sharedApplication.connectedScenes) {
        if (![scene isKindOfClass:[UIWindowScene class]]) continue;
        UIWindowScene *windowScene = (UIWindowScene *)scene;
        for (UIWindow *window in windowScene.windows) {
            if (window.isKeyWindow && !window.isHidden) {
                if (windowScene.activationState == UISceneActivationStateForegroundActive) {
                    return window;
                }
                if (fallback == nil) fallback = window;
            }
            if (fallback == nil && !window.isHidden) {
                fallback = window;
            }
        }
    }
    return fallback ?: [[UIWindow alloc] init];
}

static void alookForwardConnectionOptions(UISceneConnectionOptions *connectionOptions) {
    if (connectionOptions == nil) return;
    for (UIOpenURLContext *context in connectionOptions.URLContexts) {
        alookForwardURLToRust(context.URL);
    }
    for (NSUserActivity *activity in connectionOptions.userActivities) {
        if ([activity.activityType isEqualToString:NSUserActivityTypeBrowsingWeb] &&
            activity.webpageURL != nil) {
            alookForwardURLToRust(activity.webpageURL);
        }
    }
}

static IMP gOriginalSceneWillConnect = NULL;
static BOOL gSceneHookInstalled = NO;

static void alookSceneWillConnect(
    id self,
    SEL _cmd,
    UIScene *scene,
    UISceneSession *session,
    UISceneConnectionOptions *connectionOptions
) {
    if (gOriginalSceneWillConnect != NULL) {
        auto original = reinterpret_cast<void (*)(
            id,
            SEL,
            UIScene *,
            UISceneSession *,
            UISceneConnectionOptions *
        )>(gOriginalSceneWillConnect);
        original(self, _cmd, scene, session, connectionOptions);
    }
    alookForwardConnectionOptions(connectionOptions);
}

@interface AlookNativeOauth : NSObject <ASWebAuthenticationPresentationContextProviding>
@property (nonatomic, strong, nullable) ASWebAuthenticationSession *activeSession;
@property (nonatomic, copy, nullable) NSString *activeAttemptId;
@property (nonatomic, strong, nullable) NSURL *activeStartURL;
@property (nonatomic, weak, nullable) UIWindow *anchorWindow;
@property (nonatomic) BOOL usedSchemeFallback;
@property (nonatomic) uint64_t sessionToken;
+ (instancetype)shared;
+ (void)installSceneColdLaunchHook;
+ (BOOL)startSessionForAttempt:(NSString *)attemptId startURL:(NSString *)startURL;
+ (void)cancelSessionForAttempt:(nullable NSString *)attemptId;
@end

@implementation AlookNativeOauth

+ (void)load {
    [NSNotificationCenter.defaultCenter addObserverForName:UIApplicationDidFinishLaunchingNotification
                                                    object:nil
                                                     queue:nil
                                                usingBlock:^(__unused NSNotification *note) {
        [AlookNativeOauth installSceneColdLaunchHook];
    }];
}

+ (instancetype)shared {
    static AlookNativeOauth *instance = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        instance = [[AlookNativeOauth alloc] init];
    });
    return instance;
}

+ (void)installSceneColdLaunchHook {
    @synchronized (self) {
        if (gSceneHookInstalled) return;
        Class sceneDelegateClass = NSClassFromString(@"TaoSceneDelegate");
        if (sceneDelegateClass == Nil) return;
        SEL selector = @selector(scene:willConnectToSession:options:);
        Method method = class_getInstanceMethod(sceneDelegateClass, selector);
        if (method == NULL) return;
        gOriginalSceneWillConnect = method_setImplementation(
            method,
            reinterpret_cast<IMP>(alookSceneWillConnect)
        );
        gSceneHookInstalled = YES;
    }
}

+ (BOOL)startSessionForAttempt:(NSString *)attemptId startURL:(NSString *)startURL {
    if (attemptId.length == 0 || startURL.length == 0) return NO;
    NSString *copiedAttempt = [attemptId copy];
    NSString *copiedURL = [startURL copy];
    __block BOOL started = NO;
    void (^work)(void) = ^{
        started = [[self shared] startOnMainForAttempt:copiedAttempt startURL:copiedURL];
    };
    if ([NSThread isMainThread]) {
        work();
    } else {
        dispatch_sync(dispatch_get_main_queue(), work);
    }
    return started;
}

+ (void)cancelSessionForAttempt:(nullable NSString *)attemptId {
    NSString *copiedAttempt = [attemptId copy];
    void (^work)(void) = ^{
        [[self shared] cancelOnMainForAttempt:copiedAttempt];
    };
    if ([NSThread isMainThread]) {
        work();
    } else {
        dispatch_async(dispatch_get_main_queue(), work);
    }
}

- (ASPresentationAnchor)presentationAnchorForWebAuthenticationSession:(ASWebAuthenticationSession *)session {
    (void)session;
    UIWindow *anchor = self.anchorWindow;
    if (anchor != nil && !anchor.isHidden && anchor.windowScene != nil) {
        return anchor;
    }
    UIWindow *resolved = alookPresentationAnchorWindow();
    self.anchorWindow = resolved;
    return resolved;
}

- (BOOL)startOnMainForAttempt:(NSString *)attemptId startURL:(NSString *)startURLString {
    NSURL *url = [NSURL URLWithString:startURLString];
    if (url == nil) return NO;

    if (self.activeSession != nil) {
        self.sessionToken += 1;
        [self.activeSession cancel];
        self.activeSession = nil;
    }

    self.activeAttemptId = attemptId;
    self.activeStartURL = url;
    self.usedSchemeFallback = NO;
    self.anchorWindow = alookPresentationAnchorWindow();

    if (@available(iOS 17.4, *)) {
        return [self beginSessionWithHTTPS:YES];
    }
    return [self beginSessionWithHTTPS:NO];
}

- (BOOL)beginSessionWithHTTPS:(BOOL)preferHTTPS {
    uint64_t token = ++self.sessionToken;
    NSString *attemptId = self.activeAttemptId;
    NSURL *startURL = self.activeStartURL;
    if (attemptId.length == 0 || startURL == nil) return NO;

    ASWebAuthenticationSessionCompletionHandler completion = ^(NSURL * _Nullable callbackURL, NSError * _Nullable error) {
        void (^handle)(void) = ^{
            if (self.sessionToken != token) return;
            self.activeSession = nil;
            if (callbackURL != nil) {
                self.activeAttemptId = nil;
                self.activeStartURL = nil;
                alookForwardURLToRust(callbackURL);
                return;
            }
            BOOL isSessionError = error != nil &&
                [error.domain isEqualToString:ASWebAuthenticationSessionErrorDomain];
            BOOL isUserCancel = isSessionError &&
                error.code == ASWebAuthenticationSessionErrorCodeCanceledLogin;
            BOOL isPresentationError = isSessionError && (
                error.code == ASWebAuthenticationSessionErrorCodePresentationContextNotProvided ||
                error.code == ASWebAuthenticationSessionErrorCodePresentationContextInvalid
            );
            if (preferHTTPS && !self.usedSchemeFallback && error != nil &&
                !isUserCancel && !isPresentationError) {
                self.usedSchemeFallback = YES;
                if ([self beginSessionWithHTTPS:NO]) {
                    return;
                }
            }
            self.activeAttemptId = nil;
            self.activeStartURL = nil;
            alookNotifySessionCancelledToRust(attemptId);
        };
        if ([NSThread isMainThread]) {
            handle();
        } else {
            dispatch_async(dispatch_get_main_queue(), handle);
        }
    };

    ASWebAuthenticationSession *session = nil;
    if (@available(iOS 17.4, *)) {
        ASWebAuthenticationSessionCallback *callback = preferHTTPS
            ? [ASWebAuthenticationSessionCallback callbackWithHTTPSHost:@"auth.alook.ai"
                                                                 path:@"/auth/native/return"]
            : [ASWebAuthenticationSessionCallback callbackWithCustomScheme:@"ai.alook"];
        session = [[ASWebAuthenticationSession alloc] initWithURL:startURL
                                                         callback:callback
                                                completionHandler:completion];
    } else {
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
        session = [[ASWebAuthenticationSession alloc] initWithURL:startURL
                                                callbackURLScheme:@"ai.alook"
                                                completionHandler:completion];
#pragma clang diagnostic pop
    }
    session.presentationContextProvider = self;
    session.prefersEphemeralWebBrowserSession = NO;
    self.activeSession = session;

    BOOL started = [session start];
    if (!started) {
        self.activeSession = nil;
        if (preferHTTPS && !self.usedSchemeFallback) {
            self.usedSchemeFallback = YES;
            return [self beginSessionWithHTTPS:NO];
        }
        self.activeAttemptId = nil;
        self.activeStartURL = nil;
    }
    return started;
}

- (void)cancelOnMainForAttempt:(nullable NSString *)attemptId {
    if (self.activeSession == nil) return;
    if (attemptId.length > 0 && self.activeAttemptId != nil &&
        ![self.activeAttemptId isEqualToString:attemptId]) {
        return;
    }
    self.sessionToken += 1;
    ASWebAuthenticationSession *session = self.activeSession;
    self.activeSession = nil;
    self.activeAttemptId = nil;
    self.activeStartURL = nil;
    [session cancel];
}

@end
