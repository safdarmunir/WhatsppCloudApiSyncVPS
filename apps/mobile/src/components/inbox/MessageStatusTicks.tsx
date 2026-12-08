import * as React from 'react';
import { Ionicons } from '@expo/vector-icons';
import type { MessageStatus } from '@cloudvision/shared/messaging';
import { colors } from '../../theme/colors';

/** WhatsApp-style delivery ticks for outbound messages — driven entirely by the existing MessageStatus field. */
export function MessageStatusTicks({ status }: { status: MessageStatus }) {
  switch (status) {
    case 'PENDING':
      return <Ionicons name="time-outline" size={13} color={colors.bubbleTimestamp} />;
    case 'SENT':
      return <Ionicons name="checkmark" size={16} color={colors.bubbleTimestamp} />;
    case 'DELIVERED':
      return <Ionicons name="checkmark-done" size={16} color={colors.bubbleTimestamp} />;
    case 'READ':
      return <Ionicons name="checkmark-done" size={16} color={colors.tickRead} />;
    case 'FAILED':
      return <Ionicons name="alert-circle-outline" size={13} color={colors.danger} />;
    default:
      return null;
  }
}
