#include "bindings/bindings.h"
#import "AlookNativeTelemetry.h"
#import "AlookNetworkMonitor.h"
#import <UIKit/UIKit.h>
#import <WebKit/WebKit.h>
#import <QuartzCore/QuartzCore.h>
#import <objc/runtime.h>

static UIColor *alookLightColor(void) {
    return [UIColor colorWithRed:0.980392 green:0.964706 blue:0.933333 alpha:1.0];
}

static UIColor *alookDarkColor(void) {
    return [UIColor colorWithRed:0.0 green:0.0 blue:0.0 alpha:1.0];
}

static const void *kAlookResolvedDarkThemeKey = &kAlookResolvedDarkThemeKey;
static const void *kAlookWebBackgroundKey = &kAlookWebBackgroundKey;
static const void *kAlookWebDarkThemeKey = &kAlookWebDarkThemeKey;
static const void *kAlookThemeHandlerKey = &kAlookThemeHandlerKey;
static const void *kAlookGeometryKey = &kAlookGeometryKey;
static const void *kAlookKeyboardLayoutKey = &kAlookKeyboardLayoutKey;
static const void *kAlookCommunityRootScrollDelegateKey = &kAlookCommunityRootScrollDelegateKey;
static const void *kAlookCommunityRootURLObserversKey = &kAlookCommunityRootURLObserversKey;
static const void *kAlookStartupOverlayKey = &kAlookStartupOverlayKey;
static const void *kAlookStartupCompletedKey = &kAlookStartupCompletedKey;
static const NSInteger kAlookStartupLogoTag = 8738;
static const NSInteger kAlookStartupErrorTag = 8739;
static UIView *gAlookStartupOverlay = nil;
static BOOL gAlookStartupCompleted = NO;
static BOOL gAlookNativeCreationReady = NO;
static BOOL gAlookStartupFailed = NO;

static BOOL alookIsTauriRootController(UIViewController *viewController);

static CGRect alookNativeContentFrame(CGRect bounds, UIEdgeInsets systemInsets, BOOL isTauriRoot) {
    if (isTauriRoot) return bounds;
    return CGRectMake(systemInsets.left, systemInsets.top,
        bounds.size.width - systemInsets.left - systemInsets.right,
        bounds.size.height - systemInsets.top - systemInsets.bottom);
}

static UIEdgeInsets alookGeometryInsets(CGRect bounds, CGRect safe) {
    UIEdgeInsets insets;
    insets.left = MIN(bounds.size.width, MAX(0, CGRectGetMinX(safe) - CGRectGetMinX(bounds)));
    insets.right = MIN(bounds.size.width - insets.left, MAX(0, CGRectGetMaxX(bounds) - CGRectGetMaxX(safe)));
    insets.top = MIN(bounds.size.height, MAX(10.0, CGRectGetMinY(safe) - CGRectGetMinY(bounds)));
    insets.bottom = MIN(bounds.size.height - insets.top, MAX(0, CGRectGetMaxY(bounds) - CGRectGetMaxY(safe)));
    return insets;
}

static BOOL alookKeyboardGuideVisible(CGRect guideFrame, CGRect safeAreaFrame) {
    return !CGRectIsEmpty(guideFrame) && CGRectGetMinY(guideFrame) < CGRectGetMaxY(safeAreaFrame);
}

static NSDictionary *alookMeasureGeometry(UIViewController *controller, WKWebView *webView) {
    if (!alookIsTauriRootController(controller) || webView.superview != controller.view ||
        webView.window == nil || CGRectIsEmpty(webView.bounds)) return nil;
    CGRect bounds = webView.bounds;
    CGRect safe = [webView convertRect:controller.view.safeAreaLayoutGuide.layoutFrame fromView:controller.view];
    UIEdgeInsets insets = alookGeometryInsets(bounds, safe);
    CGFloat windowHeight = MAX(controller.view.bounds.size.height, bounds.size.height);
    CGFloat safeWindowBottom = MAX(0, CGRectGetMaxY(controller.view.bounds) - CGRectGetMaxY(controller.view.safeAreaLayoutGuide.layoutFrame));
    CGFloat windowBottom = MIN(safeWindowBottom, MAX(0, windowHeight - insets.top));
    return @{ @"top": @(insets.top), @"right": @(insets.right), @"bottom": @(insets.bottom), @"left": @(insets.left),
              @"viewportWidth": @(bounds.size.width), @"viewportHeight": @(bounds.size.height), @"caption": @NO,
              @"windowHeight": @(windowHeight),
              @"windowBottom": @(windowBottom) };
}

static BOOL alookIsTauriRootController(UIViewController *viewController) {
    Class taoViewController = NSClassFromString(@"TaoUIViewController");
    return taoViewController != Nil && [viewController isKindOfClass:taoViewController];
}

static BOOL alookShouldLockRootScrollPath(NSString *path) {
    if (path == nil) return NO;
    return [path isEqualToString:@"/c"] || [path hasPrefix:@"/c/"] ||
        [path isEqualToString:@"/sign-in"] || [path hasPrefix:@"/sign-in/"];
}

@interface AlookCommunityRootScrollDelegate : NSObject <UIScrollViewDelegate>
@property (nonatomic, weak) WKWebView *webView;
@property (nonatomic, weak) UIView *hostView;
@property (nonatomic, weak) id<UIScrollViewDelegate> previousDelegate;
@property (nonatomic) BOOL correcting;
- (void)constrainRootScrollView:(UIScrollView *)scrollView;
@end

@implementation AlookCommunityRootScrollDelegate

- (BOOL)respondsToSelector:(SEL)selector {
    return [super respondsToSelector:selector] || [self.previousDelegate respondsToSelector:selector];
}

- (id)forwardingTargetForSelector:(SEL)selector {
    id<UIScrollViewDelegate> previous = self.previousDelegate;
    if ([previous respondsToSelector:selector]) return previous;
    return [super forwardingTargetForSelector:selector];
}

- (void)scrollViewDidScroll:(UIScrollView *)scrollView {
    id<UIScrollViewDelegate> previous = self.previousDelegate;
    if ([previous respondsToSelector:_cmd]) [previous scrollViewDidScroll:scrollView];
    [self constrainRootScrollView:scrollView];
}

- (void)constrainRootScrollView:(UIScrollView *)scrollView {
    WKWebView *webView = self.webView;
    UIView *host = self.hostView;
    if (self.correcting || webView == nil || host == nil || webView.superview != host ||
        scrollView != webView.scrollView ||
        scrollView.delegate != self ||
        !alookShouldLockRootScrollPath(webView.URL.path) ||
        CGPointEqualToPoint(scrollView.contentOffset, CGPointZero)) return;

    self.correcting = YES;
    [scrollView setContentOffset:CGPointZero animated:NO];
    self.correcting = NO;
}

@end

@interface AlookCommunityRootURLObserver : NSObject
@property (nonatomic, strong, readonly) WKWebView *webView;
@property (nonatomic, weak) AlookCommunityRootScrollDelegate *scrollDelegate;
@property (nonatomic) BOOL observing;
- (instancetype)initWithWebView:(WKWebView *)webView delegate:(AlookCommunityRootScrollDelegate *)delegate;
- (void)startObserving;
@end

@implementation AlookCommunityRootURLObserver

- (instancetype)initWithWebView:(WKWebView *)webView delegate:(AlookCommunityRootScrollDelegate *)delegate {
    self = [super init];
    if (self) {
        _webView = webView;
        _scrollDelegate = delegate;
    }
    return self;
}

- (void)startObserving {
    if (_observing) return;
    [_webView addObserver:self forKeyPath:@"URL"
                 options:NSKeyValueObservingOptionInitial | NSKeyValueObservingOptionNew
                 context:(void *)kAlookCommunityRootURLObserversKey];
    _observing = YES;
}

- (void)observeValueForKeyPath:(NSString *)keyPath ofObject:(id)object
                       change:(NSDictionary<NSKeyValueChangeKey, id> *)change context:(void *)context {
    if (context == kAlookCommunityRootURLObserversKey && object == self.webView) {
        [self.scrollDelegate constrainRootScrollView:self.webView.scrollView];
        return;
    }
    [super observeValueForKeyPath:keyPath ofObject:object change:change context:context];
}

- (void)dealloc {
    if (_observing) [_webView removeObserver:self forKeyPath:@"URL" context:(void *)kAlookCommunityRootURLObserversKey];
}

@end

static void alookInstallCommunityRootScrollLock(UIViewController *controller, WKWebView *webView) {
    if (!alookIsTauriRootController(controller)) return;
    UIView *host = controller.view;
    if (host == nil || webView.superview != host) return;
    webView.scrollView.contentInsetAdjustmentBehavior = UIScrollViewContentInsetAdjustmentNever;
    webView.scrollView.delaysContentTouches = NO;
    NSMutableArray<AlookCommunityRootURLObserver *> *observers = objc_getAssociatedObject(host, kAlookCommunityRootURLObserversKey);
    if (observers == nil) {
        observers = [NSMutableArray array];
        objc_setAssociatedObject(host, kAlookCommunityRootURLObserversKey, observers, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    }
    BOOL observing = NO;
    for (AlookCommunityRootURLObserver *observer in [observers copy]) {
        if (observer.webView.superview != host) [observers removeObject:observer];
        else if (observer.webView == webView) observing = YES;
    }
    if (observing) return;

    AlookCommunityRootScrollDelegate *delegate = objc_getAssociatedObject(webView, kAlookCommunityRootScrollDelegateKey);
    if (delegate == nil) {
        delegate = [[AlookCommunityRootScrollDelegate alloc] init];
        delegate.webView = webView;
        delegate.previousDelegate = webView.scrollView.delegate;
        objc_setAssociatedObject(webView, kAlookCommunityRootScrollDelegateKey, delegate, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
        webView.scrollView.delegate = delegate;
    }
    delegate.hostView = host;
    AlookCommunityRootURLObserver *observer = [[AlookCommunityRootURLObserver alloc] initWithWebView:webView delegate:delegate];
    [observers addObject:observer];
    [observer startObserving];
}

static NSString *alookCssEasingForAnimationCurve(NSInteger curve) {
    switch (curve) {
        case 7:
            return @"cubic-bezier(0.32, 0.72, 0, 1)";
        case UIViewAnimationCurveEaseInOut:
            return @"cubic-bezier(0.42, 0, 0.58, 1)";
        case UIViewAnimationCurveEaseIn:
            return @"cubic-bezier(0.42, 0, 1, 1)";
        case UIViewAnimationCurveEaseOut:
            return @"cubic-bezier(0, 0, 0.58, 1)";
        case UIViewAnimationCurveLinear:
            return @"linear";
        default:
            return @"cubic-bezier(0.32, 0.72, 0, 1)";
    }
}

static CGFloat alookKeyboardTargetInset(UIView *host, WKWebView *webView, CGRect endFrameInScreen) {
    if (host.window == nil || webView.superview != host || CGRectIsEmpty(webView.bounds)) return 0.0;
    CGRect endFrameInHost = [host.window.screen.coordinateSpace convertRect:endFrameInScreen toCoordinateSpace:host];
    if (CGRectIsEmpty(endFrameInHost) || CGRectGetMaxY(endFrameInHost) < CGRectGetMaxY(host.bounds) - 1.0) {
        return 0.0;
    }
    CGRect intersection = CGRectIntersection(endFrameInHost, webView.frame);
    if (CGRectIsNull(intersection) || CGRectIsEmpty(intersection)) return 0.0;
    return MAX(0.0, intersection.size.height);
}

static NSDictionary *alookOverlayKeyboardPacket(
    CGFloat targetInset,
    CGFloat viewportWidth,
    NSInteger durationMs,
    NSString *easing,
    NSString *phase,
    NSUInteger sequence
) {
    return @{
        @"mode": @"overlay-gpu",
        @"targetInset": @(MAX(0.0, targetInset)),
        @"viewportWidth": @(MAX(0.0, viewportWidth)),
        @"durationMs": @(MAX((NSInteger)0, durationMs)),
        @"easing": easing ?: @"cubic-bezier(0.32, 0.72, 0, 1)",
        @"phase": phase ?: @"settled",
        @"sequence": @(sequence),
    };
}

@interface AlookKeyboardLayout : NSObject
@property (nonatomic, weak) UIView *hostView;
@property (nonatomic, weak) WKWebView *webView;
@property (nonatomic, strong) NSArray<NSLayoutConstraint *> *constraints;
@property (nonatomic) CGFloat currentKeyboardInset;
@property (nonatomic) CGFloat lastViewportWidth;
@property (nonatomic) BOOL settled;
@property (nonatomic) NSUInteger sequence;
@property (nonatomic, copy) NSDictionary *cachedSnapshot;
- (NSDictionary *)currentSnapshot;
- (void)keyboardWillChange:(NSNotification *)notification;
- (void)keyboardDidChange:(NSNotification *)notification;
@end

@implementation AlookKeyboardLayout

- (instancetype)init {
    self = [super init];
    if (self) {
        _settled = YES;
    }
    return self;
}

- (NSDictionary *)currentSnapshot {
    WKWebView *webView = self.webView;
    CGFloat width = webView != nil ? webView.bounds.size.width : self.lastViewportWidth;
    if (width <= 0.0) width = self.lastViewportWidth;
    if (self.cachedSnapshot != nil && fabs(width - self.lastViewportWidth) < 0.5) {
        return self.cachedSnapshot;
    }
    NSDictionary *snapshot = alookOverlayKeyboardPacket(
        self.currentKeyboardInset,
        width,
        0,
        @"cubic-bezier(0.32, 0.72, 0, 1)",
        @"settled",
        self.sequence
    );
    if (width > 0.0) {
        self.lastViewportWidth = width;
        self.cachedSnapshot = snapshot;
    }
    return snapshot;
}

- (void)dispatchPacket:(NSDictionary *)packet {
    WKWebView *webView = self.webView;
    if (webView == nil || packet == nil) return;
    NSData *json = [NSJSONSerialization dataWithJSONObject:packet options:0 error:nil];
    NSString *encoded = json != nil ? [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding] : nil;
    if (encoded == nil) return;
    NSString *script = [NSString stringWithFormat:
        @"window.dispatchEvent(new CustomEvent('alook:keyboard-change',{detail:%@}))", encoded];
    [webView evaluateJavaScript:script completionHandler:nil];
}

- (void)keyboardWillChange:(NSNotification *)notification {
    UIView *host = self.hostView;
    WKWebView *webView = self.webView;
    if (host.window == nil || webView == nil || webView.superview != host || CGRectIsEmpty(webView.bounds)) return;
    NSNumber *local = notification.userInfo[UIKeyboardIsLocalUserInfoKey];
    if (local != nil && !local.boolValue) return;
    CGRect endFrame = [notification.userInfo[UIKeyboardFrameEndUserInfoKey] CGRectValue];
    CGFloat targetInset = alookKeyboardTargetInset(host, webView, endFrame);
    CGFloat viewportWidth = webView.bounds.size.width;
    if (viewportWidth <= 0.0) return;
    if (self.settled && fabs(targetInset - self.currentKeyboardInset) < 0.5 &&
        fabs(viewportWidth - self.lastViewportWidth) < 0.5) {
        return;
    }
    NSTimeInterval duration = [notification.userInfo[UIKeyboardAnimationDurationUserInfoKey] doubleValue];
    NSInteger durationMs = (NSInteger)llround(MAX(0.0, MIN(1.0, duration)) * 1000.0);
    NSInteger curve = [notification.userInfo[UIKeyboardAnimationCurveUserInfoKey] integerValue];
    NSString *easing = alookCssEasingForAnimationCurve(curve);
    self.sequence += 1;
    self.currentKeyboardInset = targetInset;
    self.lastViewportWidth = viewportWidth;
    self.settled = (durationMs == 0);
    NSDictionary *packet = alookOverlayKeyboardPacket(
        targetInset,
        viewportWidth,
        durationMs,
        easing,
        durationMs > 0 ? @"animating" : @"settled",
        self.sequence
    );
    self.cachedSnapshot = packet;
    [self dispatchPacket:packet];
}

- (void)keyboardDidChange:(NSNotification *)notification {
    UIView *host = self.hostView;
    WKWebView *webView = self.webView;
    if (host.window == nil || webView == nil || webView.superview != host || CGRectIsEmpty(webView.bounds)) return;
    NSNumber *local = notification.userInfo[UIKeyboardIsLocalUserInfoKey];
    if (local != nil && !local.boolValue) return;
    CGRect endFrame = [notification.userInfo[UIKeyboardFrameEndUserInfoKey] CGRectValue];
    CGFloat targetInset = alookKeyboardTargetInset(host, webView, endFrame);
    CGFloat viewportWidth = webView.bounds.size.width;
    if (viewportWidth <= 0.0) return;
    if (self.settled && fabs(targetInset - self.currentKeyboardInset) < 0.5 &&
        fabs(viewportWidth - self.lastViewportWidth) < 0.5) {
        return;
    }
    self.sequence += 1;
    self.currentKeyboardInset = targetInset;
    self.lastViewportWidth = viewportWidth;
    self.settled = YES;
    NSDictionary *packet = alookOverlayKeyboardPacket(
        targetInset,
        viewportWidth,
        0,
        @"cubic-bezier(0.32, 0.72, 0, 1)",
        @"settled",
        self.sequence
    );
    self.cachedSnapshot = packet;
    [self dispatchPacket:packet];
}

- (void)dealloc {
    [NSNotificationCenter.defaultCenter removeObserver:self];
    [NSLayoutConstraint deactivateConstraints:_constraints];
}

@end

static void alookInstallKeyboardLayout(UIViewController *controller, WKWebView *webView) {
    if (!alookIsTauriRootController(controller) || webView.superview != controller.view) return;
    UIView *host = controller.view;
    AlookKeyboardLayout *previous = objc_getAssociatedObject(webView, kAlookKeyboardLayoutKey);
    if (previous.hostView == host) {
        return;
    }
    if (previous != nil) [NSLayoutConstraint deactivateConstraints:previous.constraints];
    AlookKeyboardLayout *layout = [[AlookKeyboardLayout alloc] init];
    layout.hostView = host;
    layout.webView = webView;
    [NSNotificationCenter.defaultCenter addObserver:layout selector:@selector(keyboardWillChange:)
        name:UIKeyboardWillChangeFrameNotification object:nil];
    [NSNotificationCenter.defaultCenter addObserver:layout selector:@selector(keyboardDidChange:)
        name:UIKeyboardDidChangeFrameNotification object:nil];
    webView.translatesAutoresizingMaskIntoConstraints = NO;
    layout.constraints = @[
        [webView.topAnchor constraintEqualToAnchor:host.topAnchor],
        [webView.leadingAnchor constraintEqualToAnchor:host.leadingAnchor],
        [webView.trailingAnchor constraintEqualToAnchor:host.trailingAnchor],
        [webView.bottomAnchor constraintEqualToAnchor:host.bottomAnchor]
    ];
    [NSLayoutConstraint activateConstraints:layout.constraints];
    objc_setAssociatedObject(webView, kAlookKeyboardLayoutKey, layout, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
}

static UIView *alookStartupHostView(UIViewController *viewController) {
    if ([gAlookStartupOverlay.superview isKindOfClass:[UIWindow class]]) {
        return gAlookStartupOverlay.superview;
    }
    return viewController.view.window ?: viewController.view;
}

static BOOL alookEffectiveDarkTheme(UIViewController *viewController) {
    NSNumber *webTheme = objc_getAssociatedObject(viewController, kAlookWebDarkThemeKey);
    if (webTheme != nil) return webTheme.boolValue;
    return viewController.traitCollection.userInterfaceStyle == UIUserInterfaceStyleDark;
}

static UIView *alookCreateStartupOverlay(void) {
    UIView *overlay = [[UIView alloc] initWithFrame:CGRectZero];
    overlay.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
    overlay.userInteractionEnabled = NO;
    overlay.accessibilityElementsHidden = YES;
    UIImageView *logo = [[UIImageView alloc] initWithImage:[UIImage imageNamed:@"SplashIcon"]];
    logo.tag = kAlookStartupLogoTag;
    logo.contentMode = UIViewContentModeScaleAspectFit;
    [overlay addSubview:logo];
    return overlay;
}

static void alookAttachStartupOverlay(UIView *overlay, UIView *host, BOOL isDark) {
    if (overlay == nil || host == nil) return;
    if (overlay.superview != host) {
        [overlay removeFromSuperview];
        [host addSubview:overlay];
    }
    overlay.frame = host.bounds;
    overlay.backgroundColor = isDark ? alookDarkColor() : alookLightColor();
    UIView *logo = [overlay viewWithTag:kAlookStartupLogoTag];
    CGFloat size = 106.0;
    CGRect safeBounds = UIEdgeInsetsInsetRect(overlay.bounds, host.safeAreaInsets);
    logo.frame = CGRectMake(
        CGRectGetMidX(overlay.bounds) - size / 2.0,
        CGRectGetMidY(overlay.bounds) - size / 2.0,
        size,
        size
    );
    if (gAlookStartupFailed) {
        logo.hidden = YES;
        overlay.accessibilityElementsHidden = NO;
        UILabel *message = (UILabel *)[overlay viewWithTag:kAlookStartupErrorTag];
        if (message == nil) {
            message = [[UILabel alloc] initWithFrame:CGRectZero];
            message.tag = kAlookStartupErrorTag;
            message.text = @"Alook could not start. Close and reopen the app.";
            message.textAlignment = NSTextAlignmentCenter;
            message.numberOfLines = 0;
            message.font = [UIFont preferredFontForTextStyle:UIFontTextStyleBody];
            message.adjustsFontForContentSizeCategory = YES;
            message.isAccessibilityElement = YES;
            [overlay addSubview:message];
        }
        message.textColor = isDark ? UIColor.whiteColor : UIColor.blackColor;
        message.frame = CGRectInset(safeBounds, 24.0, 24.0);
    }
    [host bringSubviewToFront:overlay];
}

static void alookInstallStartupOverlayInWindow(UIWindow *window) {
    if (gAlookStartupCompleted || window == nil) return;
    if (gAlookStartupOverlay == nil) gAlookStartupOverlay = alookCreateStartupOverlay();
    BOOL isDark = window.traitCollection.userInterfaceStyle == UIUserInterfaceStyleDark;
    alookAttachStartupOverlay(gAlookStartupOverlay, window, isDark);
}

static void alookSyncWebViewOpaqueSurface(UIViewController *viewController, UIColor *background) {
    if (!gAlookStartupCompleted || !alookIsTauriRootController(viewController) || background == nil) return;
    for (UIView *subview in viewController.view.subviews) {
        if (![subview isKindOfClass:[WKWebView class]]) continue;
        WKWebView *webView = (WKWebView *)subview;
        webView.backgroundColor = background;
        webView.scrollView.backgroundColor = background;
        webView.underPageBackgroundColor = background;
        webView.opaque = YES;
    }
}

static void alookApplyTheme(UIViewController *viewController, BOOL isDark) {
    NSNumber *resolvedTheme = objc_getAssociatedObject(viewController, kAlookResolvedDarkThemeKey);
    BOOL statusBarNeedsUpdate = resolvedTheme == nil || resolvedTheme.boolValue != isDark;
    objc_setAssociatedObject(
        viewController,
        kAlookResolvedDarkThemeKey,
        @(isDark),
        OBJC_ASSOCIATION_RETAIN_NONATOMIC
    );
    UIColor *webBackground = objc_getAssociatedObject(viewController, kAlookWebBackgroundKey);
    UIColor *resolvedBackground = webBackground ?: (isDark ? alookDarkColor() : alookLightColor());
    viewController.view.backgroundColor = resolvedBackground;
    alookSyncWebViewOpaqueSurface(viewController, resolvedBackground);
    if (statusBarNeedsUpdate) [viewController setNeedsStatusBarAppearanceUpdate];
}

static UIView *alookInstallStartupOverlay(UIViewController *viewController) {
    if (gAlookStartupCompleted ||
        [objc_getAssociatedObject(viewController, kAlookStartupCompletedKey) boolValue]) return nil;
    UIView *overlay = objc_getAssociatedObject(viewController, kAlookStartupOverlayKey);
    if (overlay != nil) return overlay;

    UIView *host = alookStartupHostView(viewController);
    overlay = gAlookStartupOverlay ?: alookCreateStartupOverlay();
    gAlookStartupOverlay = overlay;
    BOOL isDark = viewController.traitCollection.userInterfaceStyle == UIUserInterfaceStyleDark;
    alookAttachStartupOverlay(overlay, host, isDark);
    objc_setAssociatedObject(
        viewController,
        kAlookStartupOverlayKey,
        overlay,
        OBJC_ASSOCIATION_RETAIN_NONATOMIC
    );
    return overlay;
}

static void alookLayoutStartupOverlay(UIViewController *viewController, UIView *overlay) {
    BOOL isDark = viewController.traitCollection.userInterfaceStyle == UIUserInterfaceStyleDark;
    UIView *host = alookStartupHostView(viewController);
    alookAttachStartupOverlay(overlay, host, isDark);
}

static void alookPrepareStartupOverlay(UIViewController *viewController) {
    if (!alookIsTauriRootController(viewController)) return;
    alookApplyTheme(viewController, alookEffectiveDarkTheme(viewController));
    UIView *overlay = alookInstallStartupOverlay(viewController);
    if (overlay != nil) alookLayoutStartupOverlay(viewController, overlay);
}

static void alookFinishStartupOverlay(UIViewController *viewController) {
    if (viewController == nil || gAlookStartupFailed) return;
    UIView *overlay = objc_getAssociatedObject(viewController, kAlookStartupOverlayKey);
    [overlay removeFromSuperview];
    if (overlay == gAlookStartupOverlay) gAlookStartupOverlay = nil;
    gAlookStartupCompleted = YES;
    objc_setAssociatedObject(viewController, kAlookStartupOverlayKey, nil, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    objc_setAssociatedObject(
        viewController,
        kAlookStartupCompletedKey,
        @YES,
        OBJC_ASSOCIATION_RETAIN_NONATOMIC
    );
    alookApplyTheme(viewController, alookEffectiveDarkTheme(viewController));
}

static NSString *const kThemeObserverScript =
    @"(function(){"
    "if(window.top!==window)return;"
    "if(window.__alookThemeObserverInstalled)return;"
    "window.__alookThemeObserverInstalled=true;"
    "function background(){"
    "if(!document.body||!document.body.style)return null;"
    "var published=document.body.style.getPropertyValue('--app-edge-fade-color').trim();"
    "if(!published)return null;"
    "var c=document.createElement('canvas');c.width=c.height=1;"
    "var x=c.getContext('2d');if(!x)return null;"
    "x.fillStyle='transparent';x.fillStyle=published;"
    "x.fillRect(0,0,1,1);var p=x.getImageData(0,0,1,1).data;"
    "if(p[3]!==255)return null;"
    "return '#'+Array.from(p).slice(0,3).map(function(v){"
    "return v.toString(16).padStart(2,'0');}).join('');}"
    "function sync(){var r=document.documentElement;"
    "var d=r.classList.contains('dark');"
    "if(!d&&!r.classList.contains('light'))return;"
    "window.webkit.messageHandlers.alookTheme.postMessage({theme:d?'dark':'light',background:background()});}"
    "document.addEventListener('DOMContentLoaded',sync);"
    "window.addEventListener('load',sync);"
    "window.addEventListener('alook:theme-color-change',sync);"
    "sync();"
    "new MutationObserver(sync).observe(document.documentElement,"
    "{attributes:true,attributeFilter:['class','data-tn-mode']});"
    "})();";

static BOOL alookIsTrustedMessageOrigin(WKFrameInfo *frameInfo) {
    if (frameInfo == nil || !frameInfo.isMainFrame) return NO;
    WKSecurityOrigin *origin = frameInfo.securityOrigin;
    if (origin == nil) return NO;
    NSString *protocol = origin.protocol.lowercaseString;
    NSString *host = origin.host.lowercaseString;
    NSInteger port = origin.port;
    if ([protocol isEqualToString:@"https"] && [host isEqualToString:@"alook.ai"] &&
        (port == 0 || port == 443)) {
        return YES;
    }
    if ([protocol isEqualToString:@"alook-recovery"] && [host isEqualToString:@"localhost"] &&
        port == 0) {
        return YES;
    }
#ifdef DEBUG
    if ([protocol isEqualToString:@"http"] && [host isEqualToString:@"localhost"] &&
        port == 3000) {
        return YES;
    }
#endif
    return NO;
}

@interface AlookThemeHandler : NSObject <WKScriptMessageHandler>
@property (nonatomic, weak) UIViewController *viewController;
@property (nonatomic, weak) WKWebView *webView;
@end

@implementation AlookThemeHandler

- (void)userContentController:(WKUserContentController *)userContentController
      didReceiveScriptMessage:(WKScriptMessage *)message {
    WKWebView *webView = self.webView;
    UIViewController *controller = self.viewController;
    if (webView == nil || controller == nil || message.webView != webView ||
        !alookIsTrustedMessageOrigin(message.frameInfo) || webView.superview != controller.view ||
        objc_getAssociatedObject(webView, kAlookThemeHandlerKey) != self ||
        ![message.name isEqualToString:@"alookTheme"]) return;
    NSDictionary *payload = [message.body isKindOfClass:NSDictionary.class] ? message.body : nil;
    NSString *theme = payload != nil ? payload[@"theme"] : message.body;
    if (![theme isKindOfClass:NSString.class] ||
        (![theme isEqualToString:@"dark"] && ![theme isEqualToString:@"light"])) return;
    NSString *hex = payload[@"background"];
    UIColor *background = nil;
    if ([hex isKindOfClass:NSString.class] && hex.length == 7 && [hex hasPrefix:@"#"]) {
        unsigned int rgb = 0;
        NSScanner *scanner = [NSScanner scannerWithString:[hex substringFromIndex:1]];
        if ([scanner scanHexInt:&rgb] && scanner.isAtEnd) {
            background = [UIColor colorWithRed:((rgb >> 16) & 255) / 255.0
                                        green:((rgb >> 8) & 255) / 255.0
                                         blue:(rgb & 255) / 255.0 alpha:1.0];
        }
    }
    BOOL isDark = [theme isEqualToString:@"dark"];
    __weak WKWebView *capturedWebView = webView;
    __weak UIViewController *capturedController = controller;
    dispatch_async(dispatch_get_main_queue(), ^{
        WKWebView *currentWebView = capturedWebView;
        UIViewController *viewController = capturedController;
        if (currentWebView == nil || viewController == nil ||
            self.webView != currentWebView || self.viewController != viewController ||
            currentWebView.superview != viewController.view ||
            objc_getAssociatedObject(currentWebView, kAlookThemeHandlerKey) != self) return;
        objc_setAssociatedObject(
            viewController,
            kAlookWebDarkThemeKey,
            @(isDark),
            OBJC_ASSOCIATION_RETAIN_NONATOMIC
        );
        objc_setAssociatedObject(viewController, kAlookWebBackgroundKey, background, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
        alookApplyTheme(viewController, isDark);
    });
}

@end

static void alookInstallThemeObserver(UIViewController *controller, WKWebView *webView) {
    AlookThemeHandler *handler = objc_getAssociatedObject(webView, kAlookThemeHandlerKey);
    if (handler != nil) {
        handler.viewController = controller;
        return;
    }
    handler = [[AlookThemeHandler alloc] init];
    handler.viewController = controller;
    handler.webView = webView;
    [webView.configuration.userContentController addScriptMessageHandler:handler name:@"alookTheme"];
    WKUserScript *script = [[WKUserScript alloc]
        initWithSource:kThemeObserverScript
        injectionTime:WKUserScriptInjectionTimeAtDocumentEnd
        forMainFrameOnly:YES];
    [webView.configuration.userContentController addUserScript:script];
    objc_setAssociatedObject(webView, kAlookThemeHandlerKey, handler, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
}

@interface AlookGeometryHandler : NSObject <WKScriptMessageHandlerWithReply>
@property (nonatomic, weak) UIViewController *viewController;
@property (nonatomic, weak) WKWebView *webView;
@end

@implementation AlookGeometryHandler
- (void)userContentController:(WKUserContentController *)userContentController
      didReceiveScriptMessage:(WKScriptMessage *)message
                 replyHandler:(void (^)(id, NSString *))replyHandler {
    WKWebView *webView = self.webView;
    if (webView == nil || message.webView != webView || !alookIsTrustedMessageOrigin(message.frameInfo) ||
        ![message.body isEqual:@"snapshot"]) {
        replyHandler(nil, @"Geometry view unavailable");
        return;
    }
    replyHandler(alookMeasureGeometry(self.viewController, webView) ?: NSNull.null, nil);
}
@end

static BOOL alookViewContainsFirstResponder(UIView *view) {
    if (view.isFirstResponder) return YES;
    for (UIView *child in view.subviews) {
        if (alookViewContainsFirstResponder(child)) return YES;
    }
    return NO;
}

@interface AlookKeyboardHandler : NSObject <WKScriptMessageHandlerWithReply>
@property (nonatomic, weak) WKWebView *webView;
@property (nonatomic, weak) UIViewController *viewController;
@property (nonatomic, copy) NSString *pickerToken;
@property (nonatomic) BOOL pickerReturning;
@end

@implementation AlookKeyboardHandler

- (BOOL)hasForegroundView {
    WKWebView *webView = self.webView;
    UIViewController *controller = self.viewController;
    return webView != nil && controller != nil && webView.superview == controller.view &&
        webView.window != nil && webView.window.windowScene != nil &&
        webView.window.windowScene.activationState == UISceneActivationStateForegroundActive;
}

- (BOOL)softwareKeyboardVisible {
    AlookKeyboardLayout *layout = self.webView != nil
        ? objc_getAssociatedObject(self.webView, kAlookKeyboardLayoutKey)
        : nil;
    if (layout != nil) return layout.currentKeyboardInset > 0.5;
    UIView *host = self.viewController.view;
    return alookKeyboardGuideVisible(host.keyboardLayoutGuide.layoutFrame, host.safeAreaLayoutGuide.layoutFrame);
}

- (void)finishPickerReturn:(NSString *)token cancelled:(BOOL)cancelled
             replyHandler:(void (^)(id, NSString *))replyHandler {
    if (![self.pickerToken isEqual:token] || !self.pickerReturning) {
        replyHandler(@{ @"restoring": @NO }, nil);
        return;
    }
    self.pickerToken = nil;
    self.pickerReturning = NO;
    UIViewController *presented = self.viewController.presentedViewController;
    if (cancelled || ![self hasForegroundView] || (presented != nil && !presented.isBeingDismissed) ||
        [self softwareKeyboardVisible]) {
        replyHandler(@{ @"restoring": @NO }, nil);
        return;
    }
    NSData *json = [NSJSONSerialization dataWithJSONObject:@[token] options:0 error:nil];
    NSString *encoded = json != nil ? [[NSString alloc] initWithData:json encoding:NSUTF8StringEncoding] : nil;
    if (encoded == nil) {
        replyHandler(@{ @"restoring": @NO }, nil);
        return;
    }
    NSString *script = [NSString stringWithFormat:
        @"window.dispatchEvent(new CustomEvent('alook:composer-picker-return',{detail:%@[0]}))", encoded];
    [self.webView evaluateJavaScript:script completionHandler:nil];
    replyHandler(@{ @"restoring": @YES }, nil);
}

- (void)userContentController:(WKUserContentController *)userContentController
      didReceiveScriptMessage:(WKScriptMessage *)message
                 replyHandler:(void (^)(id, NSString *))replyHandler {
    WKWebView *webView = self.webView;
    UIViewController *controller = self.viewController;
    if (webView == nil || controller == nil || webView.superview != controller.view ||
        message.webView != webView || !alookIsTrustedMessageOrigin(message.frameInfo)) {
        replyHandler(nil, @"Keyboard view unavailable");
        return;
    }
    if ([message.body isEqual:@"snapshot"]) {
        AlookKeyboardLayout *layout = objc_getAssociatedObject(webView, kAlookKeyboardLayoutKey);
        NSDictionary *snapshot = layout != nil
            ? [layout currentSnapshot]
            : alookOverlayKeyboardPacket(0.0, webView.bounds.size.width, 0, @"cubic-bezier(0.32, 0.72, 0, 1)", @"settled", 0);
        replyHandler(snapshot, nil);
        return;
    }
    NSDictionary *body = [message.body isKindOfClass:NSDictionary.class] ? message.body : nil;
    NSString *command = [body[@"command"] isKindOfClass:NSString.class] ? body[@"command"] : nil;
    NSString *token = [body[@"token"] isKindOfClass:NSString.class] ? body[@"token"] : nil;
    if (token == nil || [[NSUUID alloc] initWithUUIDString:token] == nil) {
        replyHandler(nil, @"Invalid keyboard command");
        return;
    }
    if ([command isEqual:@"capturePicker"]) {
        BOOL captured = [self hasForegroundView] && [self softwareKeyboardVisible] &&
            alookViewContainsFirstResponder(webView);
        self.pickerToken = captured ? token : nil;
        self.pickerReturning = NO;
        replyHandler(@{ @"captured": @(captured) }, nil);
    } else if ([command isEqual:@"cancelPicker"]) {
        if ([self.pickerToken isEqual:token]) { self.pickerToken = nil; self.pickerReturning = NO; }
        replyHandler(@{ @"restoring": @NO }, nil);
    } else if ([command isEqual:@"restorePicker"]) {
        if (![self.pickerToken isEqual:token] || self.pickerReturning) {
            replyHandler(@{ @"restoring": @NO }, nil);
            return;
        }
        self.pickerReturning = YES;
        UIViewController *presented = controller.presentedViewController;
        id<UIViewControllerTransitionCoordinator> coordinator = presented.transitionCoordinator;
        if (presented != nil && presented.isBeingDismissed && coordinator != nil) {
            __weak AlookKeyboardHandler *weakSelf = self;
            BOOL registered = [coordinator animateAlongsideTransition:nil
                completion:^(id<UIViewControllerTransitionCoordinatorContext> context) {
                    AlookKeyboardHandler *handler = weakSelf;
                    if (handler == nil) { replyHandler(@{ @"restoring": @NO }, nil); return; }
                    [handler finishPickerReturn:token cancelled:context.isCancelled replyHandler:replyHandler];
                }];
            if (registered) return;
        }
        [self finishPickerReturn:token cancelled:presented != nil replyHandler:replyHandler];
    } else {
        replyHandler(nil, @"Invalid keyboard command");
    }
}

@end

@implementation UIViewController (AlookSafeArea)

+ (BOOL)alook_finishStartupOverlayForController:(UIViewController *)controller
                                      webView:(WKWebView *)webView {
    if (![NSThread isMainThread] || gAlookStartupFailed) return NO;
    if (!alookIsTauriRootController(controller) ||
        ![controller.view.subviews containsObject:webView]) return NO;
    if ([objc_getAssociatedObject(controller, kAlookStartupCompletedKey) boolValue]) return YES;
    webView.opaque = NO;
    webView.backgroundColor = UIColor.clearColor;
    webView.scrollView.backgroundColor = UIColor.clearColor;
    webView.underPageBackgroundColor = UIColor.clearColor;
    alookPrepareStartupOverlay(controller);
    if (objc_getAssociatedObject(controller, kAlookStartupOverlayKey) == nil) return NO;
    gAlookNativeCreationReady = YES;
    return YES;
}

+ (NSInteger)alook_startupDocumentForWebView:(WKWebView *)webView {
    NSURL *url = webView.URL;
    if (url == nil || url.user != nil || url.password != nil || url.query != nil) return 0;
    BOOL local = [url.scheme isEqualToString:@"alook-recovery"] &&
        [url.host isEqualToString:@"localhost"] && url.port == nil;
    if (!local) return 0;
    if ([url.path isEqualToString:@"/bootstrap"]) return 1;
    if ([url.path isEqualToString:@"/network-error"]) return 2;
    return 0;
}

+ (BOOL)alook_presentBootstrapForController:(UIViewController *)controller
                                   webView:(WKWebView *)webView {
    if (![NSThread isMainThread] || !gAlookNativeCreationReady) return NO;
    if (!alookIsTauriRootController(controller) || ![controller.view.subviews containsObject:webView]) return NO;
    alookFinishStartupOverlay(controller);
    return YES;
}

+ (void)alook_showStartupInitializationError {
    if (![NSThread isMainThread] || gAlookStartupCompleted) return;
    gAlookStartupFailed = YES;
    UIView *host = gAlookStartupOverlay.superview;
    if (host != nil) {
        BOOL isDark = host.traitCollection.userInterfaceStyle == UIUserInterfaceStyleDark;
        alookAttachStartupOverlay(gAlookStartupOverlay, host, isDark);
    }
}

+ (void)load {
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        [[NSNotificationCenter defaultCenter]
            addObserverForName:UIWindowDidBecomeVisibleNotification
            object:nil
            queue:nil
            usingBlock:^(NSNotification *notification) {
                UIWindow *window = [notification.object isKindOfClass:[UIWindow class]]
                    ? (UIWindow *)notification.object
                    : nil;
                if (window != nil && window.windowLevel == UIWindowLevelNormal) {
                    alookInstallStartupOverlayInWindow(window);
                }
            }];

        Method originalDidLoad = class_getInstanceMethod(self, @selector(viewDidLoad));
        Method swizzledDidLoad = class_getInstanceMethod(self, @selector(alook_viewDidLoad));
        method_exchangeImplementations(originalDidLoad, swizzledDidLoad);

        Method original = class_getInstanceMethod(self, @selector(viewDidLayoutSubviews));
        Method swizzled = class_getInstanceMethod(self, @selector(alook_viewDidLayoutSubviews));
        method_exchangeImplementations(original, swizzled);

        Method originalDidAppear = class_getInstanceMethod(self, @selector(viewDidAppear:));
        Method swizzledDidAppear = class_getInstanceMethod(self, @selector(alook_viewDidAppear:));
        method_exchangeImplementations(originalDidAppear, swizzledDidAppear);

        Method originalStatusBar = class_getInstanceMethod(self, @selector(preferredStatusBarStyle));
        Method swizzledStatusBar = class_getInstanceMethod(self, @selector(alook_preferredStatusBarStyle));
        method_exchangeImplementations(originalStatusBar, swizzledStatusBar);
    });
}

- (UIStatusBarStyle)alook_preferredStatusBarStyle {
    NSNumber *resolvedTheme = objc_getAssociatedObject(self, kAlookResolvedDarkThemeKey);
    if (resolvedTheme == nil) return [self alook_preferredStatusBarStyle];
    return resolvedTheme.boolValue ? UIStatusBarStyleLightContent : UIStatusBarStyleDarkContent;
}

- (void)alook_viewDidLoad {
    [self alook_viewDidLoad];
    alookPrepareStartupOverlay(self);
}

- (void)alook_viewDidAppear:(BOOL)animated {
    [self alook_viewDidAppear:animated];
    alookPrepareStartupOverlay(self);
}

- (void)alook_viewDidLayoutSubviews {
    [self alook_viewDidLayoutSubviews];
    BOOL isTauriRoot = alookIsTauriRootController(self);
    if (isTauriRoot) {
        alookPrepareStartupOverlay(self);
    }
    UIEdgeInsets insets = self.view.safeAreaInsets;
    for (UIView *subview in self.view.subviews) {
        if ([subview isKindOfClass:[WKWebView class]]) {
            CGRect bounds = self.view.bounds;
            CGRect contentFrame = alookNativeContentFrame(bounds, insets, isTauriRoot);

            WKWebView *webView = (WKWebView *)subview;
            if (isTauriRoot) {
                alookInstallKeyboardLayout(self, webView);
                alookInstallCommunityRootScrollLock(self, webView);
                NSDictionary *previousGeometry = objc_getAssociatedObject(webView, kAlookGeometryKey);
                if (previousGeometry == nil) {
                    AlookGeometryHandler *handler = [[AlookGeometryHandler alloc] init];
                    handler.viewController = self;
                    handler.webView = webView;
                    [webView.configuration.userContentController
                        addScriptMessageHandlerWithReply:handler
                        contentWorld:WKContentWorld.pageWorld
                        name:@"alookGeometry"];
                    AlookKeyboardHandler *keyboard = [[AlookKeyboardHandler alloc] init];
                    keyboard.webView = webView;
                    keyboard.viewController = self;
                    [webView.configuration.userContentController
                        addScriptMessageHandlerWithReply:keyboard
                        contentWorld:WKContentWorld.pageWorld
                        name:@"alookKeyboard"];
                    objc_setAssociatedObject(webView, kAlookGeometryKey, @{}, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
                }
            }
            if (!isTauriRoot && !CGRectEqualToRect(webView.frame, contentFrame)) webView.frame = contentFrame;
            if (isTauriRoot) {
                NSDictionary *geometry = alookMeasureGeometry(self, webView);
                NSDictionary *previousGeometry = objc_getAssociatedObject(webView, kAlookGeometryKey);
                if (geometry != nil && ![geometry isEqualToDictionary:previousGeometry]) {
                    objc_setAssociatedObject(webView, kAlookGeometryKey, geometry, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
                    [webView evaluateJavaScript:@"window.dispatchEvent(new Event('alook:geometry-change'))" completionHandler:nil];
                }
            }
            alookInstallThemeObserver(self, webView);

            alookApplyTheme(self, alookEffectiveDarkTheme(self));
        }
    }
}

@end

int main(int argc, char * argv[]) {
	ffi::alook_startup_native_entry();
	ffi::alook_mobile_push_prepare_launch();
	[AlookNativeTelemetry install];
	[AlookNetworkMonitor install];
	ffi::start_app();
	return 0;
}
