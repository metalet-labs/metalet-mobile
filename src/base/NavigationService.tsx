import { StackActions, type NavigationState } from "@react-navigation/native";
import Toast from "react-native-toast-message";
import i18n from "../language/i18n";
import {
  isExternalSignUri,
  parseExternalSignUri,
  type ExternalSignRequest,
} from "../lib/externalSignerProtocol";

// 初始化一个navigation对象
let _navigator;
const signScreen = "ExternalSignConfirmPage";
let pendingSign: ExternalSignRequest | undefined;
let reviewingSign = false;

// 设置navigator的方法
export function setTopLevelNavigator(navigatorRef) {
  _navigator = navigatorRef;
}

// Both links and scans consume malformed signing URIs here, before any other QR handler.
export function handleExternalSignUri(raw: string): boolean {
  if (!isExternalSignUri(raw)) return false;
  if (pendingSign || reviewingSign) return true;
  const result = parseExternalSignUri(raw);
  if (result.ok === false) {
    Toast.show({ type: "error", text1: result.error });
    return true;
  }
  pendingSign = result.request;
  openPendingSign();
  return true;
}

export function syncExternalSignNavigation() {
  const state: NavigationState = _navigator?.getRootState();
  if (!state) return;
  reviewingSign = state.routes.some((route) => route.name === signScreen);
  openPendingSign();
}

function openPendingSign() {
  if (!pendingSign || reviewingSign || !_navigator?.isReady()) return;
  const state: NavigationState = _navigator.getRootState();
  const current = state?.routes[state.index]?.name;
  // SplashPage first restores the wallet and resets the stack to Tabs on login.
  if (!current || current === "SplashPage") return;
  const request = pendingSign;
  pendingSign = undefined;
  const names = state.routes.map((route) => route.name);
  const tabs = names.lastIndexOf("Tabs");
  const blockedScreens = ["SplashPage", "WelcomeWalletPage", "PasswordPage", "SetPasswordPage"];
  if (tabs < 0 || names.slice(tabs + 1).some((name) => blockedScreens.includes(name))) {
    Toast.show({ type: "info", text1: i18n.t("sign_open_wallet") });
    return;
  }

  // Cover duplicate camera frames and link events until navigation commits.
  reviewingSign = true;
  if (current === "ScanPage") {
    _navigator.dispatch(StackActions.replace(signScreen, { request }));
  } else {
    _navigator.navigate(signScreen, { request });
  }
}

// 全局跳转的方法
export function navigate(routeName, myObject?) {
  if (_navigator) {
    // 对于react-navigation v5+
    _navigator.navigate(routeName, myObject);
  } else {
    console.warn("Can't navigate without a navigator!");
  }
}


export function navigatePush(routeName, params?: object) {
  if (_navigator) {
    _navigator.dispatch(StackActions.push(routeName, params));
  } else {
    console.warn("Can't navigate without a navigator!");
  }
}

export function goBack() {
  if (_navigator) {
    // 对于react-navigation v5+
    _navigator.goBack();
  } else {
    console.warn("Can't navigate without a navigator!");
  }
}

export function reSets(name: string) {
  if (_navigator) {
    _navigator.reset({
      index: 0,
      routes: [{ name: name }],
    });
  } else {
    console.warn("Can't navigate without a navigator!");
  }
}
