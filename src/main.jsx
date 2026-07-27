import React from "react";
import ReactDOM from "react-dom/client";
import { Analytics } from "@vercel/analytics/react";
import { PhantomProvider, darkTheme } from "@phantom/react-sdk";
import { AddressType } from "@phantom/browser-sdk";
import App from "./App.jsx";

// В SDK 1.0.7 любой провайдер кроме "injected" требует appId из Portal — иначе BrowserSDK падает при инициализации.
const rawAppId = import.meta.env.VITE_PHANTOM_APP_ID;
const appId =
  typeof rawAppId === "string" && rawAppId.trim() !== "" ? rawAppId.trim() : undefined;
const providers = appId
  ? ["injected", "deeplink", "google", "apple"]
  : ["injected"];

const phantomConfig = {
  providers,
  addressTypes: [AddressType.solana],
  ...(appId
    ? {
        appId,
        authOptions: {
          redirectUrl: `${window.location.origin}${window.location.pathname || "/"}`,
        },
      }
    : {}),
};

ReactDOM.createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <PhantomProvider config={phantomConfig} theme={darkTheme} appName="Crypto Bot Terminal">
      <App />
      <Analytics />
    </PhantomProvider>
  </React.StrictMode>
);
