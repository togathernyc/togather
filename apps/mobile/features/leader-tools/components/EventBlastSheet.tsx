import React, { useState } from "react";
import {
  View,
  Text,
  StyleSheet,
  TextInput,
  TouchableOpacity,
  ActivityIndicator,
  Alert,
  Modal,
  KeyboardAvoidingView,
  Keyboard,
  ScrollView,
  Platform,
} from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { useAuthenticatedMutation, api } from "@services/api/convex";
import type { Id } from "@services/api/convex";
import { DEFAULT_PRIMARY_COLOR } from "@utils/styles";
import { errorMessage } from "@utils/error-handling";
import { MAX_SMS_BLAST_RECIPIENTS } from "@togather/shared/config";
import { useTheme } from "@hooks/useTheme";

interface EventBlastSheetProps {
  visible: boolean;
  meetingId: string;
  eventTitle: string;
  onClose: () => void;
  onSent: () => void;
}

export function EventBlastSheet({
  visible,
  meetingId,
  eventTitle,
  onClose,
  onSent,
}: EventBlastSheetProps) {
  const { colors } = useTheme();
  const [message, setMessage] = useState("");
  const [isSending, setIsSending] = useState(false);

  const initiateBlast = useAuthenticatedMutation(api.functions.eventBlasts.initiate);

  const handleSend = async () => {
    if (!message.trim()) {
      Alert.alert("Empty Message", "Please enter a message to send.");
      return;
    }

    // Note: no confirm dialog. RN Web's Alert.alert is window.alert and does
    // not support multi-button callbacks, so a second confirm silently no-ops
    // on web. The sheet + Send button is already the explicit action.
    setIsSending(true);
    try {
      await initiateBlast({
        meetingId: meetingId as Id<"meetings">,
        message: message.trim(),
        channels: ["sms"],
      });
      setMessage("");
      onSent();
      onClose();
      Alert.alert("Text blast sent", "Your message is on its way.");
    } catch (error) {
      // The server refuses blasts to more than MAX_SMS_BLAST_RECIPIENTS
      // people with a readable ConvexError; show it instead of a generic one.
      Alert.alert(
        "Error",
        errorMessage(error, "Failed to send message. Please try again."),
      );
      console.error("Blast send error:", error);
    } finally {
      setIsSending(false);
    }
  };

  return (
    <Modal
      visible={visible}
      transparent
      animationType="slide"
      onRequestClose={onClose}
    >
      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
      >
        <TouchableOpacity
          style={[styles.overlay, { backgroundColor: colors.overlay }]}
          activeOpacity={1}
          onPress={onClose}
        >
          <TouchableOpacity
            activeOpacity={1}
            // Tapping the sheet outside the input (grabber, header, padding)
            // dismisses the keyboard. Stop propagation so the press doesn't
            // bubble to the backdrop's onClose (RN Web bubbles press events)
            // and close the sheet out from under the user.
            onPress={(e) => {
              e.stopPropagation();
              Keyboard.dismiss();
            }}
            style={[styles.sheet, { backgroundColor: colors.surface }]}
          >
            {/* Grabber — visual affordance that this is a draggable tray */}
            <View style={styles.grabberContainer}>
              <View style={[styles.grabber, { backgroundColor: colors.border }]} />
            </View>

            {/* Header */}
            <View style={[styles.header, { borderBottomColor: colors.border }]}>
              <Text style={[styles.title, { color: colors.text }]}>
                Text Blast
              </Text>
              <TouchableOpacity onPress={onClose}>
                <Ionicons name="close" size={24} color={colors.text} />
              </TouchableOpacity>
            </View>

            {/* Scrollable body so the Send CTA stays reachable even when a long
                message expands the input to the sheet's 80% height cap. */}
            <ScrollView
              style={styles.scroll}
              contentContainerStyle={styles.body}
              keyboardShouldPersistTaps="handled"
              keyboardDismissMode="interactive"
            >
              <Text style={[styles.subtitle, { color: colors.textSecondary }]}>
                Text everyone going to or interested in {eventTitle}. The message will also post to the event's Activity feed. Text blasts can go to up to {MAX_SMS_BLAST_RECIPIENTS} people at a time.
              </Text>

              {/* Message Input */}
              <TextInput
                style={[
                  styles.input,
                  {
                    backgroundColor: colors.surfaceSecondary,
                    color: colors.text,
                    borderColor: colors.border,
                  },
                ]}
                placeholder="Type your message..."
                placeholderTextColor={colors.textSecondary}
                value={message}
                onChangeText={setMessage}
                multiline
                maxLength={500}
                textAlignVertical="top"
              />
              <Text style={[styles.charCount, { color: colors.textSecondary }]}>
                {message.length}/500
              </Text>

              {/* Send Button */}
              <TouchableOpacity
                style={[
                  styles.sendButton,
                  { backgroundColor: DEFAULT_PRIMARY_COLOR },
                  isSending && styles.sendButtonDisabled,
                ]}
                onPress={handleSend}
                disabled={isSending || !message.trim()}
              >
                {isSending ? (
                  <ActivityIndicator color="#fff" />
                ) : (
                  <Text style={styles.sendButtonText}>Send Text Blast</Text>
                )}
              </TouchableOpacity>
            </ScrollView>
          </TouchableOpacity>
        </TouchableOpacity>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    justifyContent: "flex-end",
  },
  sheet: {
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    maxHeight: "80%",
  },
  grabberContainer: {
    alignItems: "center",
    paddingTop: 8,
    paddingBottom: 4,
  },
  grabber: {
    width: 40,
    height: 4,
    borderRadius: 2,
  },
  scroll: {
    // Shrink within the sheet's 80% height cap so the body scrolls instead of
    // pushing the Send CTA off-screen when the message is long.
    flexShrink: 1,
  },
  header: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    padding: 20,
    borderBottomWidth: 1,
  },
  title: {
    fontSize: 18,
    fontWeight: "600",
  },
  body: {
    padding: 20,
  },
  subtitle: {
    fontSize: 14,
    marginBottom: 16,
  },
  input: {
    borderWidth: 1,
    borderRadius: 12,
    padding: 14,
    fontSize: 16,
    minHeight: 100,
    // Cap growth so a long message expands the scrollable body rather than an
    // ever-taller input; the body scrolls to keep the CTA reachable.
    maxHeight: 200,
  },
  charCount: {
    fontSize: 12,
    textAlign: "right",
    marginTop: 4,
    marginBottom: 16,
  },
  sendButton: {
    borderRadius: 12,
    padding: 16,
    alignItems: "center",
    marginTop: 16,
  },
  sendButtonDisabled: {
    opacity: 0.6,
  },
  sendButtonText: {
    color: "#fff",
    fontSize: 16,
    fontWeight: "600",
  },
});
