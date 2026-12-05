/**
 * Push Notification Service for Mystiwan-E-Business
 * Handles registration, permissions, and notification handling
 * Uses expo-notifications
 */

import * as Device from "expo-device";
import Constants from "expo-constants";
import { Platform } from "react-native";
import { supabase } from "../lib/supabase";

// Conditionally import expo-notifications - will be null/fail in Expo Go
let Notifications = null;
try {
  Notifications = require("expo-notifications");

  // Configure how notifications are displayed when app is in foreground
  Notifications.setNotificationHandler({
    handleNotification: async (notification) => {
      const showBanner = notification.request.content.data?.type !== "high_priority";
      return {
        shouldShowBanner: showBanner,
        shouldShowList: showBanner,
        shouldPlaySound: true,
        shouldSetBadge: true,
      };
    },
  });
} catch (error) {
}

/**
 * Check if notifications are available (not in Expo Go)
 * @returns {boolean}
 */
function isNotificationsAvailable() {
  // Check if we're in Expo Go
  const isExpoGo = Constants.appOwnership === "expo";
  if (isExpoGo) {
    return false;
  }
  return Notifications !== null;
}

/**
 * Register for push notifications and get FCM token
 * Works for standalone/production apps using FCM
 * @returns {Promise<string|null>} FCM push token or null
 */
export async function registerForPushNotifications() {
  if (!isNotificationsAvailable()) {
    return null;
  }

  let token = null;

  if (Platform.OS === "android") {
    // Create notification channels for Android
    await Notifications.setNotificationChannelAsync("transactions", {
      name: "Transactions",
      importance: Notifications.AndroidImportance.MAX,
      vibrationPattern: [0, 250, 250, 250],
      lightColor: "#FF231F7C",
      // Must be null, not "default". Since SDK 57 this field is the name of a
      // raw resource in res/raw, and "default" is not one - passing it throws
      // "Custom sound 'default' not found in native app". `null` means "use
      // the system default", which is what we want (app.json registers no
      // custom sounds). Matches the "updates" channel below.
      sound: null,
    });

    await Notifications.setNotificationChannelAsync("updates", {
      name: "Updates",
      importance: Notifications.AndroidImportance.DEFAULT,
      vibrationPattern: [0, 250],
      lightColor: "#FFA500",
    });
  }

  if (Device.isDevice || Platform.OS === "web") {
    const { status: existingStatus } =
      await Notifications.getPermissionsAsync();
    let finalStatus = existingStatus;

    if (existingStatus !== "granted") {
      const { status } = await Notifications.requestPermissionsAsync();
      finalStatus = status;
    }

    if (finalStatus !== "granted") {
      return null;
    }

    try {
      // Get FCM device push token (works in standalone builds)
      const deviceToken = await Notifications.getDevicePushTokenAsync();
      token = deviceToken.data;
    } catch (error) {
      console.error("Error getting FCM push token:", error);
      return null;
    }
  } else {
  }

  return token;
}

/**
 * Save push token to user profile in database
 * @param {string} token - Expo push token
 * @param {string} userId - User ID
 */
export async function savePushToken(token, userId) {
  if (!token || !userId) return;

  try {
    // Determine platform
    const platform = Platform.OS; // 'ios', 'android', or 'web'

    // Determine token type (FCM or Expo)
    const tokenType = token.startsWith("ExponentPushToken") ? "expo" : "fcm";

    // Save to user_push_tokens table

    // Build upsert data - try with token_type first
    const upsertData = {
      user_id: userId,
      push_token: token,
      platform: platform,
      token_type: tokenType,
      updated_at: new Date().toISOString(),
    };

    // Try upsert with user_id,platform constraint
    let tokenError = null;
    const { error: error1 } = await supabase
      .from("user_push_tokens")
      .upsert(upsertData, { onConflict: "user_id,platform" });

    tokenError = error1;

    // If constraint doesn't exist, try without it
    if (error1?.message?.includes("constraint") || error1?.code === "42P10") {

      // Check if token exists
      const { data: existing } = await supabase
        .from("user_push_tokens")
        .select("id")
        .eq("user_id", userId)
        .eq("platform", platform)
        .single();

      if (existing) {
        // Update existing
        const { error: updateError } = await supabase
          .from("user_push_tokens")
          .update(upsertData)
          .eq("user_id", userId)
          .eq("platform", platform);
        tokenError = updateError;
      } else {
        // Insert new
        const { error: insertError } = await supabase
          .from("user_push_tokens")
          .insert(upsertData);
        tokenError = insertError;
      }
    }

    // If token_type column doesn't exist, retry without it
    if (
      tokenError?.message?.includes("token_type") ||
      tokenError?.code === "42703"
    ) {
      delete upsertData.token_type;

      const { error: error2 } = await supabase
        .from("user_push_tokens")
        .upsert(upsertData, { onConflict: "user_id,platform" });
      tokenError = error2;

      // Fallback to insert/update if still failing
      if (error2) {
        const { data: existing } = await supabase
          .from("user_push_tokens")
          .select("id")
          .eq("user_id", userId)
          .eq("platform", platform)
          .single();

        if (existing) {
          const { error: updateError } = await supabase
            .from("user_push_tokens")
            .update(upsertData)
            .eq("id", existing.id);
          tokenError = updateError;
        } else {
          const { error: insertError } = await supabase
            .from("user_push_tokens")
            .insert(upsertData);
          tokenError = insertError;
        }
      }
    }

    if (tokenError) {
      console.error("Error saving to user_push_tokens:", tokenError);
      throw new Error(
        `Failed to save push token: ${tokenError.message || "unknown database error"}`,
      );
    }

    return true;
  } catch (error) {
    console.error("Error saving push token:", error);
    return false;
  }
}

/**
 * Set up notification listeners
 * @param {Function} onNotificationReceived - Callback for received notifications
 * @param {Function} onNotificationTapped - Callback for tapped notifications
 * @returns {Object} Subscriptions object with listeners
 */
export function setupNotificationListeners(
  onNotificationReceived,
  onNotificationTapped,
) {
  if (!isNotificationsAvailable()) {
    return { remove: () => {} };
  }

  // Listener for notifications received while app is in foreground
  const notificationListener = Notifications.addNotificationReceivedListener(
    (notification) => {
      if (onNotificationReceived) {
        onNotificationReceived(notification);
      }
    },
  );

  // Listener for when user taps on notification
  const responseListener =
    Notifications.addNotificationResponseReceivedListener((response) => {
      if (onNotificationTapped) {
        onNotificationTapped(response);
      }
    });

  // Return combined subscription for cleanup
  return {
    remove: () => {
      notificationListener.remove();
      responseListener.remove();
    },
  };
}

/**
 * Send a local notification
 * @param {string} title - Notification title
 * @param {string} body - Notification body
 * @param {object} data - Additional data
 */
export async function sendLocalNotification(title, body, data = {}) {
  if (!isNotificationsAvailable()) {
    return;
  }

  await Notifications.scheduleNotificationAsync({
    content: {
      title,
      body,
      data,
      sound: true,
    },
    trigger: null, // Send immediately
  });
}
