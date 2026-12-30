import React, { useMemo, useRef, useState } from 'react';
import { Buffer } from 'buffer';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { UNSTABLE_usePreventRemove as usePreventRemove } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import * as Clipboard from 'expo-clipboard';
import { useTranslation } from 'react-i18next';
import { metaStyles, normalColor, themeColor } from '@/constant/Constants';
import { MyQrCode, TitleBar, ToastView, VerifyModal } from '@/constant/Widget';
import { useData } from '@/hooks/MyProvider';
import { wallet_mode_observer } from '@/utils/AsyncStorageUtil';
import useWalletStore from '@/stores/useWalletStore';
import type { ExternalSignRequest } from '@/lib/externalSignerProtocol';
import {
  deliverExternalSignResponse,
  executeExternalSignRequest,
  previewExternalTransaction,
} from '@/lib/externalSignerExecutor';

type Props = NativeStackScreenProps<
  { ExternalSignConfirmPage: { request: ExternalSignRequest } },
  'ExternalSignConfirmPage'
>;

const appNames = { oac: 'OAC', idbots: 'IDBots', 'idbots-mobile': 'Personal AI' };

function Field({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.field}>
      <Text style={styles.label}>{label}</Text>
      <Text selectable style={styles.value}>
        {value}
      </Text>
    </View>
  );
}

export default function ExternalSignConfirmPage({ route, navigation }: Props) {
  const { request } = route.params;
  const { t } = useTranslation();
  const { width } = useWindowDimensions();
  const { walletMode } = useData();
  const selectWallet = (state: ReturnType<typeof useWalletStore.getState>) =>
    request.chain === 'btc' ? state.btcWallet : state.mvcWallet;
  const wallet = useWalletStore(selectWallet);
  const [verifying, setVerifying] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<Awaited<ReturnType<typeof deliverExternalSignResponse>>>();
  const approvedWallet = useRef<typeof wallet>(null);
  const hasQr = result && Buffer.byteLength(result.json, 'utf8') <= 2000;
  usePreventRemove(busy, () => {});

  const preview = useMemo(() => {
    if (!wallet || request.action === 'signMessage') return null;
    try {
      return previewExternalTransaction(request);
    } catch {
      return null;
    }
  }, [request, wallet]);

  const fee =
    preview?.inputTotal == null
      ? null
      : preview.inputTotal - preview.outputs.reduce((total, output) => total + output.value, 0);
  const invalid =
    !wallet || walletMode === wallet_mode_observer
      ? t('sign_unavailable')
      : request.action !== 'signMessage' && (!preview?.outputs.length || (fee !== null && fee < 0))
        ? t(request.action === 'signMvcTx' ? 'sign_invalid_mvc' : 'sign_invalid_psbt')
        : '';

  function cancelVerification() {
    approvedWallet.current = null;
    setVerifying(false);
  }

  async function sign() {
    // Consume the approval once, even if the password input fires twice.
    const approved = approvedWallet.current;
    cancelVerification();
    if (!approved || !navigation.isFocused()) return;
    if (approved !== selectWallet(useWalletStore.getState())) {
      setError(t('sign_changed'));
      return;
    }
    setBusy(true);
    try {
      const response = await executeExternalSignRequest(request);
      setResult(await deliverExternalSignResponse(request, response));
    } catch {
      setError(t('sign_failed'));
    } finally {
      setBusy(false);
    }
  }

  async function copy() {
    try {
      if (!(await Clipboard.setStringAsync(result.json))) throw new Error('Clipboard unavailable');
      ToastView({ type: 'success', text: t('sign_copied') });
    } catch {
      ToastView({ type: 'error', text: t('sign_copy_failed') });
    }
  }

  const close = () => {
    if (!busy) navigation.goBack();
  };

  return (
    <SafeAreaView style={metaStyles.parentContainer}>
      <TitleBar title={t(result ? 'sign_complete' : 'sign_review')} event={close} />
      {verifying && <VerifyModal event={sign} eventCancel={cancelVerification} />}
      <ScrollView contentContainerStyle={styles.content} key={result ? 'result' : 'review'}>
        <View style={styles.row}>
          <Text style={styles.badge}>
            {request.app ? appNames[request.app] : t('sign_unknown')}
          </Text>
          <Text style={metaStyles.defaultText}>
            {request.action} · {request.chain.toUpperCase()}
          </Text>
        </View>
        {result ? (
          <>
            {result.error ? (
              <Text style={styles.warning}>
                {t('sign_delivery_failed')} {result.error}
              </Text>
            ) : (
              <Text style={styles.value}>{t(request.callback ? 'sign_sent' : 'sign_offline')}</Text>
            )}
            {/* Leave room for QR error correction. Larger responses remain copyable. */}
            {hasQr && (
              <View style={styles.qr}>
                <MyQrCode qrData={result.json} size={Math.min(width - 88, 320)} />
              </View>
            )}
            <Field label={t('sign_json')} value={result.json} />
          </>
        ) : (
          <>
            <Text style={styles.notice}>{t('sign_notice')}</Text>
            <Field label={t('sign_return')} value={request.callback || t('sign_offline')} />
            <Field label={t('sign_request')} value={request.requestId} />
            <Field label={t('sign_summary')} value={request.summary || '—'} />
            {wallet && (
              <Field
                label={t('sign_account')}
                value={`${wallet.getAddress()} · ${wallet.getNet()}`}
              />
            )}
            <View style={styles.card}>
              {request.action === 'signMessage' && (
                <Field label={t('sign_message')} value={request.message} />
              )}
              {preview && (
                <>
                  <Field label="SHA-256" value={preview.hash} />
                  {preview.outputs.map(({ value, destination }, index) => (
                    <Field
                      key={index}
                      label={`${t('sign_output')} ${index + 1} · ${value} sats`}
                      value={destination}
                    />
                  ))}
                  <Field
                    label={t('sign_fee')}
                    value={fee === null ? t('sign_unknown') : `${fee} sats`}
                  />
                </>
              )}
            </View>
          </>
        )}
      </ScrollView>
      {!!(invalid || error) && !result && <Text style={styles.warning}>{invalid || error}</Text>}
      <View style={styles.actions}>
        <Pressable accessibilityRole="button" disabled={busy} onPress={close} style={styles.cancel}>
          <Text style={metaStyles.defaultText}>{t(result ? 'c_done' : 'sign_reject')}</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          disabled={busy || (!result && !!invalid)}
          style={[styles.confirm, (busy || (!result && !!invalid)) && styles.disabled]}
          onPress={
            result
              ? copy
              : () => {
                  setError('');
                  approvedWallet.current = wallet;
                  setVerifying(true);
                }
          }
        >
          {busy ? (
            <ActivityIndicator color={normalColor} />
          ) : (
            <Text style={styles.buttonText}>{t(result ? 'sign_copy' : 'sign_confirm')}</Text>
          )}
        </Pressable>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  content: { padding: 20, gap: 16 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, flexWrap: 'wrap' },
  badge: {
    color: normalColor,
    backgroundColor: '#FFF1B8',
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
    fontWeight: '600',
  },
  field: { gap: 5 },
  label: { color: '#62666F', fontSize: 14, fontWeight: '500' },
  value: { color: normalColor, fontSize: 16, lineHeight: 23 },
  card: { backgroundColor: '#F5F7F9', borderRadius: 12, padding: 16, gap: 16 },
  notice: { color: '#735100', lineHeight: 20 },
  warning: { color: '#AE3028', paddingHorizontal: 20, lineHeight: 20 },
  qr: { alignItems: 'center', paddingVertical: 12 },
  actions: { flexDirection: 'row', padding: 16, gap: 12 },
  cancel: {
    minHeight: 50,
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 13,
    borderWidth: 1,
    borderColor: '#CFD2D8',
  },
  confirm: {
    minHeight: 50,
    flex: 2,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 13,
    backgroundColor: themeColor,
  },
  buttonText: { textAlign: 'center', color: normalColor, fontSize: 16, fontWeight: '600' },
  disabled: { opacity: 0.5 },
});
