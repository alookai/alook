#import "AlookNativeTelemetry.h"
#import <MetricKit/MetricKit.h>

static NSString * const kAlookTelemetryEndpoint = @"https://alook.ai/api/client-errors";
static NSString * const kAlookAnalyticsEndpoint = @"https://alook.ai/api/analytics/events";
static NSString * const kAlookProductionBundleId = @"ai.alook.ios";
static NSString * const kAlookNativeClientHeader = @"X-Alook-Client";
static NSString * const kAlookNativeClientValue = @"native";

static const NSUInteger kAlookMaxBatchEvents = 5;
static const NSUInteger kAlookMaxStackFrames = 8;
static const NSUInteger kAlookMaxLeafLeadingFrames = 6;
static const NSUInteger kAlookMaxCallStackDepth = 64;
static const NSUInteger kAlookMaxCallStackNodes = 256;
static const NSUInteger kAlookMaxMessageChars = 256;
static const NSUInteger kAlookMaxFrameChars = 160;
static const NSUInteger kAlookMaxBatchBytes = 4 * 1024;
static const NSUInteger kAlookMaxPendingReadBytes = 8 * 1024;
static const uint64_t kAlookMaxPendingAgeSecs = 7ULL * 24ULL * 60ULL * 60ULL;
static const NSInteger kAlookMaxUploadAttempts = 3;

static BOOL alookTelemetryEnabled(void) {
#if DEBUG
    BOOL buildAllowsTelemetry = NO;
#else
    BOOL buildAllowsTelemetry = YES;
#endif
    if (!buildAllowsTelemetry) {
        return NO;
    }
    NSString *bundleId = NSBundle.mainBundle.bundleIdentifier;
    if (![bundleId isEqualToString:kAlookProductionBundleId]) {
        return NO;
    }
    NSDictionary<NSString *, NSString *> *env = NSProcessInfo.processInfo.environment;
    if (env[@"XCTestConfigurationFilePath"].length > 0) {
        return NO;
    }
    NSString *ci = [env[@"CI"] stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    if (ci.length > 0) {
        return NO;
    }
    NSString *disabled = [[env[@"ALOOK_DISABLE_NATIVE_TELEMETRY"]
        stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet] lowercaseString];
    if ([disabled isEqualToString:@"1"] || [disabled isEqualToString:@"true"] || [disabled isEqualToString:@"yes"]) {
        return NO;
    }
    return YES;
}

static BOOL alookIsValidSemver(NSString * _Nullable value) {
    if (value.length == 0) {
        return NO;
    }
    static NSRegularExpression *semverRegex = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        semverRegex = [NSRegularExpression regularExpressionWithPattern:@"^\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]{1,24})?$"
                                                                options:0
                                                                  error:nil];
    });
    if (semverRegex == nil) {
        return NO;
    }
    NSRange fullRange = NSMakeRange(0, value.length);
    return [semverRegex numberOfMatchesInString:value options:0 range:fullRange] == 1;
}

static NSString *alookResolvedAppVersion(NSString * _Nullable preferred) {
    NSString *trimmedPreferred = [preferred stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    if (alookIsValidSemver(trimmedPreferred)) {
        return trimmedPreferred;
    }
    id bundleShort = [NSBundle.mainBundle objectForInfoDictionaryKey:@"CFBundleShortVersionString"];
    if ([bundleShort isKindOfClass:[NSString class]]) {
        NSString *trimmedBundle = [(NSString *)bundleShort stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
        if (alookIsValidSemver(trimmedBundle)) {
            return trimmedBundle;
        }
    }
    return @"0.0.0";
}

static NSString *alookNativeUserAgent(NSString *appVersion) {
    NSOperatingSystemVersion osVersion = NSProcessInfo.processInfo.operatingSystemVersion;
    if (osVersion.majorVersion > 0) {
        return [NSString stringWithFormat:@"AlookNative/%@ (iOS %ld)", appVersion, (long)osVersion.majorVersion];
    }
    return [NSString stringWithFormat:@"AlookNative/%@ (iOS)", appVersion];
}

static NSString *alookTruncateString(NSString *text, NSUInteger maxChars) {
    if (text.length <= maxChars) {
        return text;
    }
    NSRange range = [text rangeOfComposedCharacterSequencesForRange:NSMakeRange(0, maxChars)];
    return [text substringWithRange:range];
}

static NSString *alookSanitizeBinaryName(NSString * _Nullable raw) {
    if (raw.length == 0) {
        return @"unknown";
    }
    NSString *base = raw.lastPathComponent;
    if (base.length == 0) {
        return @"unknown";
    }
    NSMutableString *clean = [NSMutableString stringWithCapacity:MIN(base.length, 64u)];
    for (NSUInteger i = 0; i < base.length && clean.length < 64; i++) {
        unichar ch = [base characterAtIndex:i];
        BOOL allowed = (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') ||
            (ch >= '0' && ch <= '9') || ch == '_' || ch == '-' || ch == '.';
        if (allowed) {
            [clean appendFormat:@"%C", ch];
        }
    }
    return clean.length > 0 ? clean : @"unknown";
}

static NSString * _Nullable alookSanitizeBinaryUUID(NSString * _Nullable raw) {
    if (raw.length < 16 || raw.length > 40) {
        return nil;
    }
    NSMutableString *clean = [NSMutableString stringWithCapacity:raw.length];
    NSUInteger hexCount = 0;
    for (NSUInteger i = 0; i < raw.length; i++) {
        unichar ch = [raw characterAtIndex:i];
        BOOL isHex = (ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F');
        if (isHex) {
            hexCount += 1;
            [clean appendFormat:@"%C", ch];
        } else if (ch == '-') {
            [clean appendString:@"-"];
        } else {
            return nil;
        }
    }
    return hexCount >= 16 ? [clean uppercaseString] : nil;
}

static NSString *alookRedactText(NSString * _Nullable raw, NSUInteger maxChars) {
    if (raw.length == 0 || maxChars == 0) {
        return @"";
    }
    NSString *current = raw;
    static NSArray<NSRegularExpression *> *redactRegexes = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        NSArray<NSString *> *patterns = @[
            @"(?:https?|wss?|file|tauri|intent|ai\\.alook(?:\\.desktop)?|alook-recovery)://\\S+",
            @"/var/mobile/Containers/\\S+",
            @"/private/var/mobile/\\S+",
            @"/Users/[^/\\s\"'\\)>,;]+",
            @"/home/[^/\\s\"'\\)>,;]+",
            @"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}",
            @"eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{4,}",
            @"(?i)\\b(?:alook_|cmk_|cmt_|crk_|sk_|anon_|bearer_)[A-Za-z0-9._~+/=-]{4,}",
            @"(?i)\\bbearer\\s+\\S+",
            @"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}",
            @"\\b(?:\\d{1,3}\\.){3}\\d{1,3}\\b",
            @"(?i)(?:token|target|secret|code|state|attempt|ticket|nonce|verifier|ott)=[^&\\s]+",
        ];
        NSMutableArray<NSRegularExpression *> *compiled = [NSMutableArray arrayWithCapacity:patterns.count];
        for (NSString *pattern in patterns) {
            NSRegularExpression *regex = [NSRegularExpression regularExpressionWithPattern:pattern
                                                                                   options:NSRegularExpressionCaseInsensitive
                                                                                     error:nil];
            if (regex != nil) {
                [compiled addObject:regex];
            }
        }
        redactRegexes = [compiled copy];
    });

    for (NSRegularExpression *regex in redactRegexes) {
        current = [regex stringByReplacingMatchesInString:current
                                                  options:0
                                                    range:NSMakeRange(0, current.length)
                                             withTemplate:@"[r]"];
    }
    NSString *collapsed = [[current componentsSeparatedByCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet]
        componentsJoinedByString:@" "];
    while ([collapsed containsString:@"  "]) {
        collapsed = [collapsed stringByReplacingOccurrencesOfString:@"  " withString:@" "];
    }
    collapsed = [collapsed stringByTrimmingCharactersInSet:NSCharacterSet.whitespaceAndNewlineCharacterSet];
    return alookTruncateString(collapsed, maxChars);
}

static BOOL alookIsAppBinaryName(NSString *binaryName) {
    NSString *lower = binaryName.lowercaseString;
    return [lower isEqualToString:@"alook"]
        || [lower hasPrefix:@"alook-"]
        || [lower hasPrefix:@"alook."]
        || [lower hasPrefix:@"alookliveactivity"]
        || [lower hasPrefix:@"alooknotificationservice"]
        || [lower hasPrefix:@"alookshare"];
}

static NSString *alookFormatCallStackFrame(NSDictionary *frameDict, NSString * _Nonnull * _Nullable outBinary) {
    id rawBinary = frameDict[@"binaryName"];
    NSString *binaryName = [rawBinary isKindOfClass:[NSString class]]
        ? alookSanitizeBinaryName((NSString *)rawBinary)
        : @"unknown";
    if (outBinary != NULL) {
        *outBinary = binaryName;
    }
    id rawUuid = frameDict[@"binaryUUID"];
    NSString *binaryUuid = [rawUuid isKindOfClass:[NSString class]]
        ? alookSanitizeBinaryUUID((NSString *)rawUuid)
        : nil;
    id rawOffset = frameDict[@"offsetIntoBinaryTextSegment"];
    NSString *formatted = nil;
    if ([rawOffset isKindOfClass:[NSNumber class]]) {
        unsigned long long offset = [(NSNumber *)rawOffset unsignedLongLongValue];
        formatted = binaryUuid != nil
            ? [NSString stringWithFormat:@"%@ [%@] +0x%llx", binaryName, binaryUuid, offset]
            : [NSString stringWithFormat:@"%@ +0x%llx", binaryName, offset];
    } else {
        formatted = binaryUuid != nil
            ? [NSString stringWithFormat:@"%@ [%@]", binaryName, binaryUuid]
            : binaryName;
    }
    return alookTruncateString(formatted, kAlookMaxFrameChars);
}

static NSArray<NSString *> *alookExtractCallStackFramesFromJSONData(NSData * _Nullable jsonData) {
    if (jsonData.length == 0) {
        return @[];
    }
    id parsed = [NSJSONSerialization JSONObjectWithData:jsonData options:0 error:nil];
    if (![parsed isKindOfClass:[NSDictionary class]]) {
        return @[];
    }
    id rawStacks = ((NSDictionary *)parsed)[@"callStacks"];
    if (![rawStacks isKindOfClass:[NSArray class]]) {
        return @[];
    }
    NSArray *callStacks = (NSArray *)rawStacks;
    if (callStacks.count == 0) {
        return @[];
    }

    NSDictionary *selectedStack = nil;
    for (id candidate in callStacks) {
        if (![candidate isKindOfClass:[NSDictionary class]]) {
            continue;
        }
        NSDictionary *dict = (NSDictionary *)candidate;
        if (selectedStack == nil) {
            selectedStack = dict;
        }
        id attributed = dict[@"threadAttributed"];
        if ([attributed isKindOfClass:[NSNumber class]] && [(NSNumber *)attributed boolValue]) {
            selectedStack = dict;
            break;
        }
    }
    if (selectedStack == nil) {
        return @[];
    }

    id rootFramesObj = selectedStack[@"callStackRootFrames"];
    if (![rootFramesObj isKindOfClass:[NSArray class]]) {
        return @[];
    }
    NSArray *rootFrames = (NSArray *)rootFramesObj;
    if (rootFrames.count == 0) {
        return @[];
    }

    // MetricKit MXCallStackTree stores thread entry frames at the root and crashing frames at the leaves.
    // Find the deepest root-to-leaf path (bounded by depth and node cap) so innermost crash frames are preserved.
    NSMutableArray<NSDictionary *> *worklist = [NSMutableArray array];
    for (NSInteger i = (NSInteger)rootFrames.count - 1; i >= 0; i--) {
        id node = rootFrames[(NSUInteger)i];
        if ([node isKindOfClass:[NSDictionary class]]) {
            [worklist addObject:@{ @"node": node, @"path": @[ node ] }];
        }
    }

    NSArray<NSDictionary *> *deepestPath = @[];
    NSUInteger visited = 0;
    while (worklist.count > 0 && visited < kAlookMaxCallStackNodes) {
        NSDictionary *entry = worklist.lastObject;
        [worklist removeLastObject];
        visited += 1;

        NSDictionary *frameDict = entry[@"node"];
        NSArray<NSDictionary *> *path = entry[@"path"];
        if (path.count > deepestPath.count) {
            deepestPath = path;
        }
        if (path.count >= kAlookMaxCallStackDepth) {
            continue;
        }
        id subFramesObj = frameDict[@"subFrames"];
        if ([subFramesObj isKindOfClass:[NSArray class]]) {
            NSArray *subFrames = (NSArray *)subFramesObj;
            for (NSInteger i = (NSInteger)subFrames.count - 1; i >= 0; i--) {
                id child = subFrames[(NSUInteger)i];
                if ([child isKindOfClass:[NSDictionary class]]) {
                    NSArray<NSDictionary *> *childPath = [path arrayByAddingObject:(NSDictionary *)child];
                    [worklist addObject:@{ @"node": child, @"path": childPath }];
                }
            }
        }
    }

    if (deepestPath.count == 0) {
        return @[];
    }

    NSMutableArray<NSString *> *leafFirstFrames = [NSMutableArray arrayWithCapacity:deepestPath.count];
    NSMutableArray<NSNumber *> *leafFirstIsApp = [NSMutableArray arrayWithCapacity:deepestPath.count];
    for (NSInteger i = (NSInteger)deepestPath.count - 1; i >= 0; i--) {
        NSString *binaryName = @"unknown";
        NSString *cleanFrame = alookFormatCallStackFrame(deepestPath[(NSUInteger)i], &binaryName);
        if (cleanFrame.length > 0) {
            [leafFirstFrames addObject:cleanFrame];
            [leafFirstIsApp addObject:@(alookIsAppBinaryName(binaryName))];
        }
    }

    if (leafFirstFrames.count <= kAlookMaxStackFrames) {
        return [leafFirstFrames copy];
    }

    NSMutableArray<NSString *> *selected = [NSMutableArray arrayWithCapacity:kAlookMaxStackFrames];
    NSMutableArray<NSNumber *> *pickedIndices = [NSMutableArray arrayWithCapacity:kAlookMaxStackFrames];
    NSUInteger leading = MIN(kAlookMaxLeafLeadingFrames, leafFirstFrames.count);
    for (NSUInteger i = 0; i < leading; i++) {
        [selected addObject:leafFirstFrames[i]];
        [pickedIndices addObject:@(i)];
    }
    for (NSUInteger i = leading; i < leafFirstFrames.count && selected.count < kAlookMaxStackFrames; i++) {
        if ([leafFirstIsApp[i] boolValue]) {
            [selected addObject:leafFirstFrames[i]];
            [pickedIndices addObject:@(i)];
        }
    }
    for (NSUInteger i = leading; i < leafFirstFrames.count && selected.count < kAlookMaxStackFrames; i++) {
        if (![pickedIndices containsObject:@(i)]) {
            [selected addObject:leafFirstFrames[i]];
            [pickedIndices addObject:@(i)];
        }
    }
    return [selected copy];
}

static NSArray<NSString *> *alookExtractCallStackFrames(MXCallStackTree * _Nullable callStackTree) {
    if (callStackTree == nil) {
        return @[];
    }
    return alookExtractCallStackFramesFromJSONData([callStackTree JSONRepresentation]);
}

static BOOL alookShouldDeleteForStatusCode(NSInteger statusCode) {
    if (statusCode >= 200 && statusCode <= 299) {
        return YES;
    }
    if (statusCode >= 400 && statusCode <= 499 && statusCode != 408 && statusCode != 429) {
        return YES;
    }
    return NO;
}

static NSData * _Nullable alookEncodeBoundedBatch(NSArray<NSDictionary *> *events) {
    if (events.count == 0) {
        return nil;
    }
    NSArray<NSDictionary *> *sliced = events.count > kAlookMaxBatchEvents
        ? [events subarrayWithRange:NSMakeRange(0, kAlookMaxBatchEvents)]
        : events;

    NSData *data = [NSJSONSerialization dataWithJSONObject:@{ @"events": sliced } options:0 error:nil];
    if (data != nil && data.length <= kAlookMaxBatchBytes) {
        return data;
    }

    NSMutableArray<NSDictionary *> *trimmed = [NSMutableArray arrayWithCapacity:sliced.count];
    for (NSDictionary *event in sliced) {
        NSMutableDictionary *copy = [event mutableCopy];
        [copy removeObjectForKey:@"stack"];
        id msg = copy[@"message"];
        if ([msg isKindOfClass:[NSString class]]) {
            copy[@"message"] = alookTruncateString((NSString *)msg, 128);
        }
        [trimmed addObject:copy];
    }
    data = [NSJSONSerialization dataWithJSONObject:@{ @"events": trimmed } options:0 error:nil];
    if (data != nil && data.length <= kAlookMaxBatchBytes) {
        return data;
    }
    return nil;
}

@interface AlookNativeTelemetry () <MXMetricManagerSubscriber, NSURLSessionTaskDelegate>
@property (nonatomic, strong) NSURLSession *session;
@property (nonatomic, strong) dispatch_queue_t ioQueue;
@property (nonatomic) BOOL subscriberRegistered;
@end

@implementation AlookNativeTelemetry

+ (instancetype)sharedInstance {
    static AlookNativeTelemetry *sharedInstance = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        sharedInstance = [[AlookNativeTelemetry alloc] initPrivate];
    });
    return sharedInstance;
}

- (instancetype)initPrivate {
    self = [super init];
    if (self != nil) {
        NSURLSessionConfiguration *config = NSURLSessionConfiguration.ephemeralSessionConfiguration;
        config.timeoutIntervalForRequest = 10.0;
        config.timeoutIntervalForResource = 15.0;
        config.HTTPCookieAcceptPolicy = NSHTTPCookieAcceptPolicyNever;
        config.HTTPShouldSetCookies = NO;
        config.URLCache = nil;
        config.URLCredentialStorage = nil;
        _session = [NSURLSession sessionWithConfiguration:config delegate:self delegateQueue:nil];
        _ioQueue = dispatch_queue_create("ai.alook.native-telemetry.io", DISPATCH_QUEUE_SERIAL);
        _subscriberRegistered = NO;
    }
    return self;
}

+ (void)install {
    AlookNativeTelemetry *instance = [self sharedInstance];
    [instance registerSubscriberIfNeeded];
}

+ (void)submitEventJson:(NSString *)eventJson {
    [self submitJson:eventJson toEndpoint:kAlookTelemetryEndpoint];
}

+ (void)submitAnalyticsJson:(NSString *)eventJson {
    [self submitJson:eventJson toEndpoint:kAlookAnalyticsEndpoint];
}

+ (void)submitJson:(NSString *)eventJson toEndpoint:(NSString *)endpoint {
    if (!alookTelemetryEnabled() || eventJson.length == 0) {
        return;
    }
    NSData *rawData = [eventJson dataUsingEncoding:NSUTF8StringEncoding];
    if (rawData.length == 0 || rawData.length > kAlookMaxBatchBytes) {
        return;
    }
    id parsed = [NSJSONSerialization JSONObjectWithData:rawData options:0 error:nil];
    if (![parsed isKindOfClass:[NSDictionary class]]) {
        return;
    }
    NSDictionary *eventDict = (NSDictionary *)parsed;
    NSString *appVersion = alookResolvedAppVersion(
        [eventDict[@"appVersion"] isKindOfClass:[NSString class]] ? eventDict[@"appVersion"] : nil
    );
    NSData *batchData = alookEncodeBoundedBatch(@[ eventDict ]);
    if (batchData == nil) {
        return;
    }
    [[self sharedInstance] postBatchData:batchData endpoint:endpoint appVersion:appVersion completion:nil];
}

+ (void)flushPendingCrashAtPath:(NSString *)filePath {
    if (!alookTelemetryEnabled() || filePath.length == 0) {
        return;
    }
    NSString *copiedPath = [filePath copy];
    AlookNativeTelemetry *instance = [self sharedInstance];
    dispatch_async(instance.ioQueue, ^{
        [instance flushPendingCrashOnIoQueueAtPath:copiedPath];
    });
}

+ (NSArray<NSString *> *)extractCallStackFramesFromJSONData:(nullable NSData *)jsonData {
    return alookExtractCallStackFramesFromJSONData(jsonData);
}

- (void)registerSubscriberIfNeeded {
    @synchronized (self) {
        if (self.subscriberRegistered || !alookTelemetryEnabled()) {
            return;
        }
        [MXMetricManager.sharedManager addSubscriber:self];
        self.subscriberRegistered = YES;
    }
}

- (void)URLSession:(NSURLSession *)session
              task:(NSURLSessionTask *)task
willPerformHTTPRedirection:(NSHTTPURLResponse *)response
        newRequest:(NSURLRequest *)request
 completionHandler:(void (^)(NSURLRequest * _Nullable))completionHandler {
    (void)session;
    (void)task;
    (void)response;
    (void)request;
    completionHandler(nil);
}

- (void)didReceiveDiagnosticPayloads:(NSArray<MXDiagnosticPayload *> *)payloads {
    if (!alookTelemetryEnabled() || payloads.count == 0) {
        return;
    }

    NSMutableArray<NSDictionary *> *events = [NSMutableArray array];
    for (MXDiagnosticPayload *payload in payloads) {
        for (MXCrashDiagnostic *crash in payload.crashDiagnostics) {
            NSMutableArray<NSString *> *parts = [NSMutableArray array];
            if (crash.signal != nil) {
                [parts addObject:[NSString stringWithFormat:@"signal=%@", crash.signal]];
            }
            if (crash.exceptionType != nil) {
                [parts addObject:[NSString stringWithFormat:@"exc=%@", crash.exceptionType]];
            }
            if (crash.exceptionCode != nil) {
                [parts addObject:[NSString stringWithFormat:@"code=%@", crash.exceptionCode]];
            }
            if (crash.terminationReason.length > 0) {
                NSString *cleanReason = alookRedactText(crash.terminationReason, 160);
                if (cleanReason.length > 0) {
                    [parts addObject:cleanReason];
                }
            }
            NSString *message = parts.count > 0
                ? alookTruncateString([parts componentsJoinedByString:@" "], kAlookMaxMessageChars)
                : @"iOS MetricKit crash diagnostic";
            NSArray<NSString *> *stack = alookExtractCallStackFrames(crash.callStackTree);

            NSMutableDictionary *event = [@{
                @"platform": @"ios",
                @"kind": @"native_exception",
                @"appVersion": alookResolvedAppVersion(crash.applicationVersion),
                @"surface": @"/other",
                @"boundary": @"ios_metrickit",
                @"name": @"MXCrashDiagnostic",
                @"code": @"metrickit_crash",
                @"message": message,
            } mutableCopy];
            if (stack.count > 0) {
                event[@"stack"] = stack;
            }
            [events addObject:event];
        }

        for (MXHangDiagnostic *hang in payload.hangDiagnostics) {
            NSMeasurement<NSUnitDuration *> *msDuration = [hang.hangDuration measurementByConvertingToUnit:NSUnitDuration.milliseconds];
            long long elapsedMs = llround(msDuration.doubleValue);
            if (elapsedMs < 0) {
                elapsedMs = 0;
            } else if (elapsedMs > 3600000) {
                elapsedMs = 3600000;
            }
            NSArray<NSString *> *stack = alookExtractCallStackFrames(hang.callStackTree);
            NSMutableDictionary *event = [@{
                @"platform": @"ios",
                @"kind": @"native_exception",
                @"appVersion": alookResolvedAppVersion(hang.applicationVersion),
                @"surface": @"/other",
                @"boundary": @"ios_metrickit",
                @"name": @"MXHangDiagnostic",
                @"code": @"metrickit_hang",
                @"message": [NSString stringWithFormat:@"iOS main thread hang (%lld ms)", elapsedMs],
                @"state": @{ @"elapsedMs": @(elapsedMs) },
            } mutableCopy];
            if (stack.count > 0) {
                event[@"stack"] = stack;
            }
            [events addObject:event];
        }
    }

    if (events.count == 0) {
        return;
    }

    NSUInteger cursor = 0;
    while (cursor < events.count) {
        NSUInteger chunkLen = MIN(kAlookMaxBatchEvents, events.count - cursor);
        NSArray<NSDictionary *> *chunk = [events subarrayWithRange:NSMakeRange(cursor, chunkLen)];
        cursor += chunkLen;
        NSString *appVersion = alookResolvedAppVersion(chunk.firstObject[@"appVersion"]);
        NSData *batchData = alookEncodeBoundedBatch(chunk);
        if (batchData != nil) {
            [self postBatchData:batchData appVersion:appVersion completion:nil];
        }
    }
}

- (void)flushPendingCrashOnIoQueueAtPath:(NSString *)filePath {
    NSFileManager *fm = NSFileManager.defaultManager;
    NSDictionary<NSFileAttributeKey, id> *attrs = [fm attributesOfItemAtPath:filePath error:nil];
    if (attrs == nil) {
        return;
    }
    NSString *fileType = attrs[NSFileType];
    unsigned long long fileSize = [attrs[NSFileSize] unsignedLongLongValue];
    if (![fileType isEqualToString:NSFileTypeRegular] || fileSize == 0 || fileSize > kAlookMaxPendingReadBytes) {
        [fm removeItemAtPath:filePath error:nil];
        return;
    }
    NSData *rawData = [NSData dataWithContentsOfFile:filePath];
    if (rawData.length == 0) {
        [fm removeItemAtPath:filePath error:nil];
        return;
    }
    id parsed = [NSJSONSerialization JSONObjectWithData:rawData options:0 error:nil];
    if (![parsed isKindOfClass:[NSDictionary class]]) {
        [fm removeItemAtPath:filePath error:nil];
        return;
    }
    NSDictionary *record = (NSDictionary *)parsed;
    id createdAtObj = record[@"createdAtEpochSecs"];
    id attemptsObj = record[@"attempts"];
    id eventObj = record[@"event"];
    if (![createdAtObj isKindOfClass:[NSNumber class]] ||
        ![attemptsObj isKindOfClass:[NSNumber class]] ||
        ![eventObj isKindOfClass:[NSDictionary class]]) {
        [fm removeItemAtPath:filePath error:nil];
        return;
    }

    uint64_t createdAt = [(NSNumber *)createdAtObj unsignedLongLongValue];
    NSInteger attempts = [(NSNumber *)attemptsObj integerValue];
    uint64_t nowSecs = (uint64_t)MAX(0.0, NSDate.date.timeIntervalSince1970);
    uint64_t ageSecs = nowSecs >= createdAt ? (nowSecs - createdAt) : 0;
    if (ageSecs > kAlookMaxPendingAgeSecs || attempts < 0 || attempts >= kAlookMaxUploadAttempts) {
        [fm removeItemAtPath:filePath error:nil];
        return;
    }

    NSDictionary *eventDict = (NSDictionary *)eventObj;
    NSString *appVersion = alookResolvedAppVersion(
        [eventDict[@"appVersion"] isKindOfClass:[NSString class]] ? eventDict[@"appVersion"] : nil
    );
    NSData *batchData = alookEncodeBoundedBatch(@[ eventDict ]);
    if (batchData == nil) {
        [fm removeItemAtPath:filePath error:nil];
        return;
    }

    NSDictionary *recordCopy = [record copy];
    [self postBatchData:batchData appVersion:appVersion completion:^(NSInteger statusCode) {
        dispatch_async(self.ioQueue, ^{
            NSFileManager *innerFm = NSFileManager.defaultManager;
            if (statusCode > 0 && alookShouldDeleteForStatusCode(statusCode)) {
                [innerFm removeItemAtPath:filePath error:nil];
                return;
            }
            NSInteger nextAttempts = attempts + 1;
            if (nextAttempts >= kAlookMaxUploadAttempts) {
                [innerFm removeItemAtPath:filePath error:nil];
                return;
            }
            NSMutableDictionary *updated = [recordCopy mutableCopy];
            updated[@"attempts"] = @(nextAttempts);
            NSData *encoded = [NSJSONSerialization dataWithJSONObject:updated options:0 error:nil];
            if (encoded != nil && encoded.length <= kAlookMaxBatchBytes) {
                [encoded writeToFile:filePath options:NSDataWritingAtomic error:nil];
            } else {
                [innerFm removeItemAtPath:filePath error:nil];
            }
        });
    }];
}

- (void)postBatchData:(NSData *)batchData
           appVersion:(NSString *)appVersion
           completion:(void (^ _Nullable)(NSInteger statusCode))completion {
    [self postBatchData:batchData endpoint:kAlookTelemetryEndpoint appVersion:appVersion completion:completion];
}

- (void)postBatchData:(NSData *)batchData
             endpoint:(NSString *)endpoint
           appVersion:(NSString *)appVersion
           completion:(void (^ _Nullable)(NSInteger statusCode))completion {
    if (!alookTelemetryEnabled() || batchData.length == 0) {
        if (completion != nil) {
            completion(0);
        }
        return;
    }
    NSURL *url = [NSURL URLWithString:endpoint];
    if (url == nil) {
        if (completion != nil) {
            completion(0);
        }
        return;
    }
    NSMutableURLRequest *request = [NSMutableURLRequest requestWithURL:url
                                                           cachePolicy:NSURLRequestReloadIgnoringLocalCacheData
                                                       timeoutInterval:10.0];
    request.HTTPMethod = @"POST";
    request.HTTPShouldHandleCookies = NO;
    request.HTTPBody = batchData;
    [request setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
    [request setValue:kAlookNativeClientValue forHTTPHeaderField:kAlookNativeClientHeader];
    [request setValue:alookNativeUserAgent(appVersion) forHTTPHeaderField:@"User-Agent"];

    NSURLSessionDataTask *task = [self.session dataTaskWithRequest:request
                                                 completionHandler:^(__unused NSData * _Nullable data,
                                                                     NSURLResponse * _Nullable response,
                                                                     NSError * _Nullable error) {
        NSInteger statusCode = 0;
        if (error == nil && [response isKindOfClass:[NSHTTPURLResponse class]]) {
            statusCode = [(NSHTTPURLResponse *)response statusCode];
        }
        if (completion != nil) {
            completion(statusCode);
        }
    }];
    [task resume];
}

@end
