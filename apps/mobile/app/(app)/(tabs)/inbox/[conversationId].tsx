import * as React from 'react';
import { FlatList, Keyboard, KeyboardAvoidingView, Platform, StyleSheet, Text, View } from 'react-native';
import { Stack, useLocalSearchParams } from 'expo-router';
import { useQueryClient } from '@tanstack/react-query';
import type { MessageSummary } from '@cloudvision/shared/messaging';
import { isCustomerServiceWindowOpen } from '@cloudvision/shared/messaging';
import { useConversation } from '../../../../src/hooks/useConversation';
import { useReadMarkers } from '../../../../src/hooks/useReadMarkers';
import { EmptyState, ErrorState } from '../../../../src/components';
import {
  ChatSkeleton,
  ChatWallpaper,
  Composer,
  ConversationHeader,
  DateSeparator,
  MessageBubble,
} from '../../../../src/components/inbox';
import { colors } from '../../../../src/theme/colors';
import { isSameDay, formatDateSeparator } from '../../../../src/lib/chat-dates';
import { computeMessageAnimationState, createInitialMessageAnimationState } from '../../../../src/lib/message-animation';

type ChatListItem =
  | { key: string; kind: 'separator'; label: string }
  | { key: string; kind: 'message'; message: MessageSummary };

export default function ConversationDetailScreen() {
  const { conversationId } = useLocalSearchParams<{ conversationId: string }>();
  const { messages, sendReply } = useConversation(conversationId);
  const { markConversationRead } = useReadMarkers();
  const queryClient = useQueryClient();
  const [draft, setDraft] = React.useState('');
  const [headerHeight, setHeaderHeight] = React.useState(0);
  const listRef = React.useRef<FlatList<ChatListItem>>(null);
  const hasScrolledOnce = React.useRef(false);

  const messagesData = messages.data?.messages;
  const messageList = React.useMemo(() => messagesData ?? [], [messagesData]);
  const conversationSummary = messages.data?.conversation;

  const lastInboundAt = React.useMemo(() => {
    const inbound = messageList.filter((m) => m.direction === 'INBOUND');
    if (inbound.length === 0) return null;
    return inbound.reduce((latest, m) => (m.createdAt > latest ? m.createdAt : latest), inbound[0]!.createdAt);
  }, [messageList]);
  const windowOpen = isCustomerServiceWindowOpen(lastInboundAt);

  const handleSend = React.useCallback(() => {
    const body = draft.trim();
    if (!body) return;
    setDraft('');
    sendReply.mutate({ body });
  }, [draft, sendReply]);

  const handleRetry = React.useCallback(
    (message: MessageSummary) => {
      if (!message.body) return;
      sendReply.mutate({ body: message.body, retryMessageId: message.id });
    },
    [sendReply],
  );

  // Server already returns messages oldest → newest (see inbox.service.ts
  // listMessages: `orderBy: { createdAt: 'asc' }`); this just inserts
  // WhatsApp-style day separators on top of that existing order.
  const items = React.useMemo<ChatListItem[]>(() => {
    const out: ChatListItem[] = [];
    let lastCreatedAt: string | null = null;
    for (const message of messageList) {
      if (!lastCreatedAt || !isSameDay(lastCreatedAt, message.createdAt)) {
        out.push({ key: `sep-${message.id}`, kind: 'separator', label: formatDateSeparator(message.createdAt) });
      }
      out.push({ key: message.id, kind: 'message', message });
      lastCreatedAt = message.createdAt;
    }
    return out;
  }, [messageList]);

  // Which message ids should play MessageBubble's entrance animation (see
  // src/lib/message-animation.ts for the actual diff logic — kept as a pure
  // function so it's unit-testable on its own). Computed and committed
  // synchronously during render (React's documented "adjust state when a
  // prop changes" pattern — see
  // https://react.dev/learn/you-might-not-need-an-effect), guarded by the
  // `processedMessageList !== messageList` check so it only runs once per
  // actual data change rather than looping: setState during render causes
  // React to immediately re-render before committing, and on that re-render
  // the guard is already false. This (rather than a ref written during
  // render, or setState inside a useEffect) is what this project's lint
  // config requires for derived state like this.
  const [animationState, setAnimationState] = React.useState(createInitialMessageAnimationState);
  if (!messages.isLoading && messageList !== animationState.processedMessageList) {
    setAnimationState(computeMessageAnimationState(animationState, messageList));
  }
  const { newMessageIds } = animationState;

  // Mark read the moment this conversation's latest message is known, and
  // again any time it changes while the screen stays open (a new message
  // arriving while you're already looking at the thread counts as read
  // too, same as WhatsApp). There's no server-side mark-as-read endpoint —
  // see src/hooks/useReadMarkers.ts for why this has to be client-side —
  // so this also nudges the inbox/dashboard queries to refetch, covering
  // anything that did change server-side while this screen was open.
  const conversationLastMessageAt = conversationSummary?.lastMessageAt;
  const hasConversation = Boolean(conversationSummary);
  React.useEffect(() => {
    if (!conversationId || !hasConversation) return;
    markConversationRead(conversationId, conversationLastMessageAt ?? null);
    queryClient.invalidateQueries({ queryKey: ['inbox', 'conversations'] });
  }, [conversationId, hasConversation, conversationLastMessageAt, markConversationRead, queryClient]);

  // Auto-scroll to the newest message: on first load, after sending, and
  // whenever polling picks up a new inbound message (all show up here as an
  // `items.length` change).
  React.useEffect(() => {
    if (items.length === 0) return;
    const animated = hasScrolledOnce.current;
    hasScrolledOnce.current = true;
    const frame = requestAnimationFrame(() => listRef.current?.scrollToEnd({ animated }));
    return () => cancelAnimationFrame(frame);
  }, [items.length]);

  // The list's own height shrinks when the keyboard opens (KeyboardAvoidingView
  // below), but a FlatList holds its scroll *offset*, not "distance from the
  // bottom" — so without this, opening the keyboard can leave the newest
  // message trapped above the fold instead of pinned just above it. Re-run
  // scrollToEnd the moment the keyboard finishes opening. `keyboardWillShow`
  // only exists on iOS (lets the scroll animate in sync with the keyboard);
  // Android only ever fires `keyboardDidShow`.
  React.useEffect(() => {
    const event = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const subscription = Keyboard.addListener(event, () => {
      listRef.current?.scrollToEnd({ animated: true });
    });
    return () => subscription.remove();
  }, []);

  const headerScreen = (
    <Stack.Screen
      options={{
        header: () => (
          <ConversationHeader
            displayName={conversationSummary?.contactDisplayName ?? conversationSummary?.contactWaId ?? null}
            phoneNumber={conversationSummary?.contactWaId ?? null}
            seed={conversationId ?? 'conversation'}
            onHeightChange={setHeaderHeight}
          />
        ),
      }}
    />
  );

  if (messages.isLoading) {
    return (
      <>
        {headerScreen}
        <View style={styles.flex}>
          <ChatSkeleton />
        </View>
      </>
    );
  }
  if (messages.isError) {
    return (
      <>
        {headerScreen}
        <ErrorState
          message={messages.error instanceof Error ? messages.error.message : undefined}
          onRetry={() => messages.refetch()}
        />
      </>
    );
  }

  return (
    <KeyboardAvoidingView
      style={styles.flex}
      // Expo's default Android windowSoftInputMode is "resize", but that
      // resize doesn't reliably reach screen content rendered through
      // react-native-screens (the native-stack navigator expo-router uses
      // here) — the composer stays exactly where it was and the keyboard
      // just covers it. Explicitly shrinking height on Android (mirroring
      // padding on iOS) is the standard fix for that combination.
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      // The custom header is mounted by the navigator via
      // `Stack.Screen options={{ header }}`, not as our own child, so its
      // height isn't already included in this view's measured layout.
      // ConversationHeader reports its real (safe-area-inclusive) height
      // back through onHeightChange instead of guessing a fixed number.
      keyboardVerticalOffset={headerHeight}
    >
      {headerScreen}
      <ChatWallpaper />
      <FlatList
        ref={listRef}
        style={styles.list}
        contentContainerStyle={styles.listContent}
        data={items}
        keyExtractor={(item) => item.key}
        onContentSizeChange={() => listRef.current?.scrollToEnd({ animated: false })}
        ListEmptyComponent={
          <EmptyState icon="chatbubble-ellipses-outline" title="No messages yet" message="Say hello to get the conversation started." />
        }
        renderItem={({ item }) =>
          item.kind === 'separator' ? (
            <DateSeparator label={item.label} />
          ) : (
            <MessageBubble message={item.message} isNew={newMessageIds.has(item.message.id)} onRetry={handleRetry} />
          )
        }
      />

      {!windowOpen ? (
        <View style={styles.windowClosedBanner}>
          <Text style={styles.windowClosedText}>
            The 24-hour customer service window is closed. You can&apos;t send a free-form reply until the
            contact messages you again.
          </Text>
        </View>
      ) : null}

      <Composer
        value={draft}
        onChangeText={setDraft}
        onSend={handleSend}
        editable={windowOpen}
        placeholder={windowOpen ? 'Message' : 'Reply unavailable'}
      />
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1, backgroundColor: colors.chatBackground },
  list: { flex: 1 },
  listContent: { paddingVertical: 12 },
  windowClosedBanner: { backgroundColor: 'rgba(210,153,34,0.15)', padding: 10 },
  windowClosedText: { color: colors.warning, fontSize: 12 },
});
