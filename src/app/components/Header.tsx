import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useLocation } from "react-router";
import { Search, Heart, FileText, Globe, X, Sun, Moon, User, Layers3 } from "lucide-react";
import { useI18n } from "../i18n/i18n";
import { useTheme } from "../theme/theme";
import { useStore } from "../store/store";
import { useBackend } from "../backend/db";
import { fetchPublicMarketplaceTicker, type MarketplaceAnnouncement } from "../backend/dashboardApi";
import { IdeaLogo } from "./IdeaLogo";
import { DiscoveryNavigation } from "./DiscoveryNavigation";
import "./Header.css";

export function Header() {
  const { t, locale, setLocale } = useI18n();
  const { mode, toggle } = useTheme();
  const { products, favorites, quote } = useStore();
  const { session } = useBackend();
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const accountPopup = useRef<HTMLDivElement>(null);
  const [scrolled, setScrolled] = useState(false);
  const [announcement, setAnnouncement] = useState<MarketplaceAnnouncement | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const isHome = pathname === "/";
  const isOverlayRoute =
    isHome ||
    pathname === "/login" ||
    pathname === "/register" ||
    pathname === "/register/customer" ||
    pathname === "/register/business" ||
    pathname === "/business/login" ||
    pathname === "/admin/login";
  useEffect(() => {
    let active = true;
    void fetchPublicMarketplaceTicker()
      .then(rows => { if (active) setAnnouncement(rows[0] ?? null); })
      .catch(() => { if (active) setAnnouncement(null); });
    return () => { active = false; };
  }, []);
  useEffect(() => {
    const onScroll = () => setScrolled(current => {
      const next = window.scrollY > 28;
      return next === current ? current : next;
    });
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);
  const text = (en: string, ar: string, fr: string) => ({ en, ar, fr })[locale];
  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    if (open && !node.open) node.showModal();
    else if (!open && node.open) node.close();
  }, [open]);
  // Navigation via browser history also closes the menu, including on iOS Safari.
  useEffect(() => { setOpen(false); }, [pathname]);
  useEffect(() => { setAccountOpen(false); }, [pathname]);
  useEffect(() => {
    if (!accountOpen) return;
    const onPointer = (event: PointerEvent) => {
      if (!accountPopup.current?.contains(event.target as Node)) setAccountOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setAccountOpen(false);
        accountPopup.current?.querySelector("button")?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [accountOpen]);
  const account = session ? session.role === "business" ? "/business" : session.role === "admin" ? "/admin" : "/account" : "/login";
  const controls = (insideMenu = false) => <>
    <span className="idea-header-languages"><Globe size={15} aria-hidden="true" />
      {(["en", "ar", "fr"] as const).map(code => <button key={code} aria-label={{en:"English",ar:"العربية",fr:"Français"}[code]} aria-pressed={locale === code} onClick={() => setLocale(code)}>{code.toUpperCase()}</button>)}
    </span>
    <button onClick={toggle} aria-label={text("Toggle theme", "تغيير المظهر", "Changer le thème")} title={text("Toggle theme", "تغيير المظهر", "Changer le thème")}>{mode === "dark" ? <Sun size={21} /> : <Moon size={21} />}</button>
    <Link className="idea-header-favorites" to="/favorites" aria-label={t("fav.title")} onClick={() => setOpen(false)}><Heart size={20} />{favorites.length > 0 && <small>{favorites.length}</small>}</Link>
    <Link to="/request-quote/new" aria-label={t("quote.title")} onClick={() => setOpen(false)}><FileText size={19} />{quote.length > 0 && <small>{quote.length}</small>}</Link>
    {!insideMenu && <div className="idea-account-navigation" ref={accountPopup}>
    <button
      type="button"
      className={session ? "idea-header-account is-signed-in" : "idea-header-account"}
      aria-label={session ? t("nav.account") + " — " + session.name : text("Account options", "خيارات الحساب", "Options du compte")}
      aria-controls="idea-header-account-dropdown"
      aria-expanded={accountOpen}
      onClick={() => { setOpen(false); setAccountOpen(value => !value); }}
    >
      {session ? (
        session.photoURL ? (
          <img
            src={session.photoURL}
            alt={session.name}
            referrerPolicy="no-referrer"
            className="idea-header-account-avatar"
          />
        ) : (
          <span className="idea-header-account-initial" aria-hidden="true">
            {(session.name || "I").trim().charAt(0).toUpperCase()}
          </span>
        )
      ) : (
        <User size={20} />
      )}
    </button>
    {accountOpen && <div id="idea-header-account-dropdown" className="idea-header-account-dropdown">
      {session ? <Link to={account} onClick={() => setAccountOpen(false)}>{t("nav.account")}</Link> : <>
        <Link to="/login">{t("nav.signIn")}</Link>
        <Link to="/register/customer">{text("Create customer account", "إنشاء حساب عميل", "Créer un compte client")}</Link>
        <Link to="/business/login">{text("Company sign in", "دخول الشركات", "Connexion entreprise")}</Link>
        <Link to="/admin/login">{text("Admin sign in", "دخول الإدارة", "Connexion administrateur")}</Link>
      </>}
    </div>}
    </div>}
  </>;
  return <>
    <header className={`idea-reference-header${isHome ? " idea-reference-header--home" : ""}${isOverlayRoute ? " idea-reference-header--overlay" : ""}${scrolled ? " is-scrolled" : ""}${open ? " is-menu-open" : ""}`}>
      <div className="idea-reference-header-row" dir={locale === "ar" ? "rtl" : "ltr"}>
        <div className="idea-brand-navigation">
          <button className="idea-reference-logo idea-brand-menu-trigger" type="button"
            aria-label={text("Open site navigation", "فتح قائمة الموقع", "Ouvrir la navigation")}
            aria-haspopup="dialog" aria-expanded={open} aria-controls="idea-navigation-drawer"
            onClick={() => { setAccountOpen(false); setOpen(true); }}><IdeaLogo compact /></button>
        </div>
        <div className="idea-reference-ticker">
          <div className="idea-catalogue-announcement" dir={locale === "ar" ? "rtl" : "ltr"}>
            <span aria-hidden="true">✦</span>
            {announcement ? (
              <>
                <span>{locale === "ar" ? announcement.text_ar : announcement.text_en}</span>
                <span aria-hidden="true">✦</span>
                {announcement.link_path && announcement.link_path.startsWith("/") && !announcement.link_path.startsWith("//") &&
                  <Link to={announcement.link_path}>{text("Learn more", "اعرف المزيد", "En savoir plus")}</Link>}
              </>
            ) : (
              <>
                <span>{text(`${products.length} products in the catalogue · Explore surfaces & plan your space`, `${products.length} منتج في الكتالوج · اكتشف الخامات وصمّم مساحتك`, `${products.length} produits au catalogue · Découvrez les surfaces`)}</span>
                <span aria-hidden="true">✦</span>
                <Link to="/products">{text("Learn more", "اعرف المزيد", "En savoir plus")}</Link>
              </>
            )}
          </div>
        </div>
        <div className="idea-reference-actions">{controls()}</div>
      </div>
    </header>
    <dialog ref={dialog} id="idea-navigation-drawer" className="idea-navigation-drawer" dir={locale === "ar" ? "rtl" : "ltr"} aria-label={text("Site menu", "قائمة الموقع", "Menu du site")} onClose={() => setOpen(false)} onCancel={() => setOpen(false)} onClick={event => { if (event.target === event.currentTarget) setOpen(false); }}>
      <div className="idea-navigation-content">
        <div className="idea-navigation-top"><button onClick={() => setOpen(false)} aria-label={text("Close menu", "إغلاق القائمة", "Fermer le menu")}><X size={22} /></button></div>
        <a className="idea-navigation-visualizer" href="/ai-room-visualizer/">
          <Layers3 size={19} aria-hidden="true" />{text("Room visualizer", "عارض الخامات", "Visualiseur de pièces")}
        </a>
        <div className="idea-navigation-controls">{controls(true)}</div>
        <form onSubmit={event => { event.preventDefault(); navigate(`/products?q=${encodeURIComponent(q)}`); setOpen(false); }}>
          <input aria-label={t("search.placeholder")} placeholder={t("search.placeholder")} value={q} onChange={event => setQ(event.target.value)} />
          <button type="submit" aria-label={text("Search", "بحث", "Rechercher")}><Search size={20} /></button>
        </form>
        <DiscoveryNavigation onNavigate={() => setOpen(false)} />
        <nav className="idea-navigation-tools">
          <Link to="/" onClick={() => setOpen(false)}>{text("Home", "الرئيسية", "Accueil")}</Link>
          <Link to="/register/customer" onClick={() => setOpen(false)}>{text("Customer account", "حساب العميل", "Compte client")}</Link>
          <Link to="/register/business" onClick={() => setOpen(false)}>{text("Business account", "حساب الشركات", "Compte entreprise")}</Link>
          <Link to="/admin/login" onClick={() => setOpen(false)}>{text("Admin access", "دخول الإدارة", "Accès admin")}</Link>
          <Link to="/room-designer/3d" onClick={() => setOpen(false)}>{text("3D Studio", "استوديو ثلاثي الأبعاد", "Studio 3D")}</Link>
          <Link to={account} onClick={() => setOpen(false)}>{session ? t("nav.account") : t("nav.signIn")}</Link>
        </nav>
      </div>
    </dialog>
  </>;
}
