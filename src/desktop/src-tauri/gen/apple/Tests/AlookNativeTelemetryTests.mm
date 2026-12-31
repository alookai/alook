#import "../Sources/alook-desktop/AlookNativeTelemetry.h"
#import <Foundation/Foundation.h>
#include <assert.h>
#include <stdio.h>

static NSDictionary *makeChain(NSArray<NSDictionary *> *frames) {
    NSDictionary *current = nil;
    for (NSInteger i = (NSInteger)frames.count - 1; i >= 0; i--) {
        NSMutableDictionary *node = [frames[(NSUInteger)i] mutableCopy];
        if (current != nil) {
            node[@"subFrames"] = @[ current ];
        }
        current = node;
    }
    return current;
}

static NSData *encodeTree(NSArray<NSDictionary *> *callStacks) {
    NSData *data = [NSJSONSerialization dataWithJSONObject:@{ @"callStacks": callStacks } options:0 error:nil];
    assert(data != nil);
    return data;
}

static void testDeep20FrameTreeReturnsLeafFramesNotDyldOrMain(void) {
    NSString *uuid = @"550e8400-e29b-41d4-a716-446655440000";
    NSMutableArray<NSDictionary *> *chain = [NSMutableArray array];
    NSArray<NSString *> *binaries = @[
        @"dyld", @"Alook", @"UIKitCore", @"CoreFoundation", @"GraphicsServices",
        @"Foundation", @"WebKit", @"JavaScriptCore", @"QuartzCore", @"Alook",
        @"CFNetwork", @"Security", @"libdispatch.dylib", @"libobjc.A.dylib",
        @"CoreAutoLayout", @"AttributeGraph", @"libc++abi.dylib", @"libsystem_c.dylib",
        @"libsystem_pthread.dylib", @"libsystem_kernel.dylib",
    ];
    assert(binaries.count == 20);
    for (NSUInteger i = 0; i < binaries.count; i++) {
        [chain addObject:@{
            @"binaryName": binaries[i],
            @"binaryUUID": uuid,
            @"offsetIntoBinaryTextSegment": @(0x1000 + i * 0x10),
        }];
    }

    // Put a non-attributed thread first and the attributed 20-frame thread second.
    NSDictionary *otherThread = @{
        @"threadAttributed": @NO,
        @"callStackRootFrames": @[ @{ @"binaryName": @"dyld", @"offsetIntoBinaryTextSegment": @0x10 } ],
    };
    NSDictionary *crashedThread = @{
        @"threadAttributed": @YES,
        @"callStackRootFrames": @[ makeChain(chain) ],
    };

    NSArray<NSString *> *frames = [AlookNativeTelemetry
        extractCallStackFramesFromJSONData:encodeTree(@[ otherThread, crashedThread ])];
    assert(frames.count == 8);
    // Leading 6 frames must be the innermost crashing leaf frames (indices 19..14).
    assert([frames[0] isEqualToString:@"libsystem_kernel.dylib [550E8400-E29B-41D4-A716-446655440000] +0x1130"]);
    assert([frames[1] isEqualToString:@"libsystem_pthread.dylib [550E8400-E29B-41D4-A716-446655440000] +0x1120"]);
    assert([frames[2] isEqualToString:@"libsystem_c.dylib [550E8400-E29B-41D4-A716-446655440000] +0x1110"]);
    assert([frames[5] isEqualToString:@"CoreAutoLayout [550E8400-E29B-41D4-A716-446655440000] +0x10e0"]);
    // Remaining 2 slots must prioritize deeper app binary frames (indices 9 and 1), never dyld.
    assert([frames[6] isEqualToString:@"Alook [550E8400-E29B-41D4-A716-446655440000] +0x1090"]);
    assert([frames[7] isEqualToString:@"Alook [550E8400-E29B-41D4-A716-446655440000] +0x1010"]);
    for (NSString *frame in frames) {
        assert(![frame hasPrefix:@"dyld "]);
    }
}

static void testBranchingAndExtensionAndInvalidInputs(void) {
    // Deep branch beats shallow branch; extension binary is prioritized; short stack preserves all frames.
    NSDictionary *shallow = @{ @"binaryName": @"UIKitCore", @"offsetIntoBinaryTextSegment": @0x20 };
    NSDictionary *deep = makeChain(@[
        @{ @"binaryName": @"AlookLiveActivityExtension", @"offsetIntoBinaryTextSegment": @0x30 },
        @{ @"binaryName": @"SwiftUI", @"offsetIntoBinaryTextSegment": @0x40 },
        @{ @"binaryName": @"libswiftCore.dylib", @"offsetIntoBinaryTextSegment": @0x50 },
    ]);
    NSDictionary *root = @{
        @"binaryName": @"dyld",
        @"offsetIntoBinaryTextSegment": @0x10,
        @"subFrames": @[ shallow, deep ],
    };
    NSArray<NSString *> *frames = [AlookNativeTelemetry
        extractCallStackFramesFromJSONData:encodeTree(@[ @{
            @"threadAttributed": @YES,
            @"callStackRootFrames": @[ root ],
        } ])];
    assert(frames.count == 4);
    assert([frames[0] isEqualToString:@"libswiftCore.dylib +0x50"]);
    assert([frames[2] isEqualToString:@"AlookLiveActivityExtension +0x30"]);
    assert([frames[3] isEqualToString:@"dyld +0x10"]);

    // Malformed / nil / empty inputs fail closed with empty array.
    assert([AlookNativeTelemetry extractCallStackFramesFromJSONData:nil].count == 0);
    assert([AlookNativeTelemetry extractCallStackFramesFromJSONData:[NSData data]].count == 0);
    assert([AlookNativeTelemetry extractCallStackFramesFromJSONData:[@"not json" dataUsingEncoding:NSUTF8StringEncoding]].count == 0);
}

int main(void) {
    @autoreleasepool {
        testDeep20FrameTreeReturnsLeafFramesNotDyldOrMain();
        testBranchingAndExtensionAndInvalidInputs();
    }
    printf("AlookNativeTelemetryTests PASS\n");
    return 0;
}
