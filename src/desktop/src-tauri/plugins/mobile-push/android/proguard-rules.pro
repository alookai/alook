-keep class ai.alook.plugin.mobilepush.AlookFirebaseMessagingService { *; }
-keep class ai.alook.plugin.mobilepush.AlookSmallWidgetProvider { *; }
-keep class ai.alook.plugin.mobilepush.AlookMediumWidgetProvider { *; }

# Reflected by Jackson ObjectMapper in OwnerDeviceAuthStore, MobilePushPlugin,
# DirectReplyReceiver, and ConversationNotificationState. Omit `public` so
# package-private Kotlin `private data class` models remain matched under R8 full mode.
-keep class ai.alook.plugin.mobilepush.OwnerDeviceAuthPublic { *; }
-keep class ai.alook.plugin.mobilepush.OwnerDeviceAuthSecretRecord { *; }
-keep class ai.alook.plugin.mobilepush.DirectReplySignMeta { *; }

