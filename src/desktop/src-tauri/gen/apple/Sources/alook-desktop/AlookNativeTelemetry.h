#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

@interface AlookNativeTelemetry : NSObject

+ (instancetype)sharedInstance;
+ (void)install;
+ (void)submitEventJson:(NSString *)eventJson;
+ (void)submitAnalyticsJson:(NSString *)eventJson;
+ (void)flushPendingCrashAtPath:(NSString *)filePath;
+ (NSArray<NSString *> *)extractCallStackFramesFromJSONData:(nullable NSData *)jsonData;

@end

NS_ASSUME_NONNULL_END
