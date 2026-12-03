// The exact storefront Header and its real providers, mounted outside the studio's React root.
import { createRoot } from "react-dom/client";
import { Router, createPath, type Navigator } from "react-router";
import { Header } from "./app/components/Header";
import { I18nProvider } from "./app/i18n/i18n";
import { ThemeProvider } from "./app/theme/theme";
import { BackendProvider } from "./app/backend/db";
import { StoreProvider } from "./app/store/store";
import "./styles/index.css";
import "./styles/mobile-responsive.css";

const navigator: Navigator = {
  createHref: to => typeof to === "string" ? to : createPath(to),
  go: delta => window.history.go(delta),
  push: to => window.location.assign(typeof to === "string" ? to : createPath(to)),
  replace: to => window.location.replace(typeof to === "string" ? to : createPath(to)),
};
const mount = document.getElementById("idea-shared-header");
if (!mount) throw new Error("IDEA shared header mount missing");
createRoot(mount).render(
  <Router location={window.location.pathname + window.location.search + window.location.hash} navigator={navigator}>
    <I18nProvider><ThemeProvider><BackendProvider><StoreProvider><Header /></StoreProvider></BackendProvider></ThemeProvider></I18nProvider>
  </Router>
);
