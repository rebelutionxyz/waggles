// WAGGLES_KEYKEEP1 (native) — lost-key notice. Ported from TALK_KEYKEEP1 item 3.
// Shown when this install lost its local secret key but the Bee already has
// device keys on the server. New messages still work; this only explains it.
// Mounted once in the root layout; dismiss is persisted in AsyncStorage.

import { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useAuth } from '@/lib/auth';
import { dismissLostKeyNotice, getLostKeyNotice, onLostKey } from '@/lib/e2ee';

export function LostKeyNotice() {
  const { beeId } = useAuth();
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (!beeId) {
      setVisible(false);
      return;
    }
    let cancelled = false;
    void getLostKeyNotice(beeId).then((at) => {
      if (!cancelled) setVisible(at !== null);
    });
    const unsubscribe = onLostKey((lostFor) => {
      if (lostFor === beeId) setVisible(true);
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [beeId]);

  if (!visible || !beeId) return null;

  const dismiss = () => {
    void dismissLostKeyNotice(beeId);
    setVisible(false);
  };

  return (
    <View style={styles.bar} accessibilityRole="alert">
      <Text style={styles.text}>
        This device lost its saved key. Your other devices will share your messages automatically when they open Waggles.
      </Text>
      <Pressable onPress={dismiss} accessibilityRole="button" hitSlop={8}>
        <Text style={styles.action}>OK</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#888',
  },
  text: { flex: 1, fontSize: 13 },
  action: { fontSize: 13, fontWeight: '600' },
});
