import { View, Text } from "react-native";
import React, { useEffect, useState } from "react";
import PasswordPay from "react-native-password-pay";
import { SafeAreaView } from "react-native-safe-area-context";
import { WalletManager } from "@metalet/utxo-wallet-service";
import { QRScanner } from "../../constant/Widget";

export default function PasswordPage() {
  // }, []);

  //密码测试
  // return (
  //   <SafeAreaView style={{ flex: 1 }}>
  //     <View style={{ flex: 1, justifyContent: "center", alignItems: "center" }}>
  //       <PasswordPay
  //         maxLength={6}
  //         onChange={(value) => {
  //           console.log("输入的密码：", value);
  //         }}
  //       ></PasswordPay>
  //     </View>
  //   </SafeAreaView>
  // );

  // 扫一扫测试
  return (
    <View style={{ flex: 1 }}>
      <QRScanner handleScan={(data)=>{
        console.log("扫码结果：", data);
      }}/>
    </View>
  );
}
