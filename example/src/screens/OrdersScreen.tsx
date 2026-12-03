/**
 * OrdersScreen — `useIdleTask` background analytics batch.
 *
 * Pulling to refresh (or first settle) schedules a chunked analytics/sync
 * pass through `scheduleIdle` (scheduling: 'idle', priority 'background' by
 * default). The task:
 *   - runs inside idle callbacks only while this route is settled,
 *   - is deduped by key — a second refresh while pending replaces the first,
 *   - checks `signal.aborted` between batches so cancellation is cheap,
 *   - is cancelled automatically if the screen unmounts.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from 'react-native';
import { useIdleTask } from 'react-native-smooth-task/native-stack';
import type { TaskHandle } from 'react-native-smooth-task/native-stack';

const ORDERS = Array.from({ length: 40 }, (_, i) => ({
  id: `order-${i}`,
  total: (19.99 + i * 3.5).toFixed(2),
}));

/** Simulated analytics flush of one batch — ~30ms of "work". */
function flushAnalyticsBatch(batch: string[], signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('aborted'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      console.log(`[analytics] flushed ${batch.length} events`);
      resolve();
    }, 30);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function OrdersScreen({
  onOpenOrder,
  onOpenStaticOrder,
}: {
  onOpenOrder: (orderId: string) => void;
  onOpenStaticOrder: (orderId: string) => void;
}) {
  const scheduleIdle = useIdleTask();
  const [refreshing, setRefreshing] = useState(false);
  const pendingRef = useRef<TaskHandle | null>(null);

  const scheduleAnalytics = useCallback(() => {
    // Latest-wins dedupe: a previous still-pending 'orders-analytics' task in
    // this route's scope is cancelled and replaced.
    const handle = scheduleIdle(
      async (signal) => {
        for (let i = 0; i < ORDERS.length && !signal.aborted; i += 10) {
          const batch = ORDERS.slice(i, i + 10).map((o) => o.id);
          try {
            await flushAnalyticsBatch(batch, signal);
          } catch (error) {
            if (!signal.aborted) throw error;
            break;
          }
        }
      },
      { key: 'orders-analytics' } // priority defaults to 'background'
    );
    pendingRef.current = handle;
  }, [scheduleIdle]);

  const onRefresh = useCallback(() => {
    setRefreshing(true);
    scheduleAnalytics();
    setTimeout(() => setRefreshing(false), 600);
  }, [scheduleAnalytics]);

  // Kick off the batch once on mount — it waits for settle + idle.
  useEffect(() => {
    scheduleAnalytics();
    return () => pendingRef.current?.cancel();
  }, [scheduleAnalytics]);

  return (
    <View style={styles.container}>
      <FlatList
        data={ORDERS}
        keyExtractor={(o) => o.id}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
        ListHeaderComponent={
          <Pressable
            style={styles.staticButton}
            onPress={() => onOpenStaticOrder('visible-static')}
          >
            <Text style={styles.staticButtonText}>Open no-animation detail</Text>
          </Pressable>
        }
        renderItem={({ item }) => (
          <Pressable style={styles.row} onPress={() => onOpenOrder(item.id)}>
            <Text style={styles.rowTitle}>{item.id}</Text>
            <Text style={styles.rowTotal}>${item.total}</Text>
          </Pressable>
        )}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#fff' },
  staticButton: {
    backgroundColor: '#1f3a8a',
    borderRadius: 8,
    margin: 12,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  staticButtonText: { color: '#fff', fontSize: 14, fontWeight: '600' },
  row: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#e3e5e9',
  },
  rowTitle: { fontSize: 15, fontWeight: '500' },
  rowTotal: { fontSize: 15, color: '#555' },
});
