import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Link, useNavigate, useLocation } from "react-router";
import { Search, Heart, FileText, Globe, X, Sun, Moon, User } from "lucide-react";
import { useI18n } from "../i18n/i18n";
import { useTheme } from "../theme/theme";
import { useStore } from "../store/store";
import { useBackend } from "../backend/db";
import { fetchPublicMarketplaceTicker, type MarketplaceAnnouncement } from "../backend/dashboardApi";
import { IdeaLogo } from "./IdeaLogo";
import { DiscoveryNavigation } from "./DiscoveryNavigation";
import { NavigationMenu, NavigationMenuList, NavigationMenuItem, NavigationMenuTrigger, NavigationMenuContent, NavigationMenuLink } from "./ui/navigation-menu";
import "./Header.css";

export function Header() {
  const { t, locale, setLocale } = useI18n();
  const { mode, toggle } = useTheme();
  const { products, favorites, quote } = useStore();
  const { session } = useBackend();
  const [q, setQ] = useState("");
  const [viewportWidth, setViewportWidth] = useState(() => document.documentElement.clientWidth);
  useEffect(() => {
    const update = () => setViewportWidth(document.documentElement.clientWidth);
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    observer?.observe(document.documentElement);
    window.addEventListener("resize", update);
    window.visualViewport?.addEventListener("resize", update);
    update();
    return () => { observer?.disconnect(); window.removeEventListener("resize", update); window.visualViewport?.removeEventListener("resize", update); };
  }, []);
  const [open, setOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const accountPopup = useRef<HTMLDivElement>(null);
  const brandPopup = useRef<HTMLDivElement>(null);
  const [scrolled, setScrolled] = useState(false);
  const [announcement, setAnnouncement] = useState<MarketplaceAnnouncement | null>(null);
  const navigate = useNavigate();
  const { pathname, key } = useLocation();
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

  // Navigation via browser history also closes the menu, including on iOS Safari.
  useLayoutEffect(() => { setOpen(false); setAccountOpen(false); }, [key]);
  useEffect(() => {
    if (!accountOpen && !open) return;
    const pointer = (e: PointerEvent) => {
      const target = e.target as Node;
      if (!accountPopup.current?.contains(target)) setAccountOpen(false);
      if (!brandPopup.current?.contains(target)) setOpen(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (accountOpen) { setAccountOpen(false); accountPopup.current?.querySelector("button")?.focus(); }
      else if (open) { setOpen(false); brandPopup.current?.querySelector("button")?.focus(); }
    };
    document.addEventListener("pointerdown", pointer);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("pointerdown", pointer); document.removeEventListener("keydown", escape); };
  }, [accountOpen, open]);
  const account = session ? session.role === "business" ? "/business" : session.role === "admin" ? "/admin" : "/account" : "/login";
  const controls = (insideMenu = false) => <>
    <span className="idea-header-languages"><Globe size={15} aria-hidden="true" />
      {(["en", "ar", "fr"] as const).map(code => <button key={code} aria-label={{en:"English",ar:"العربية",fr:"Français"}[code]} aria-pressed={locale === code} onClick={() => setLocale(code)}>{code.toUpperCase()}</button>)}
    </span>
    <button onClick={toggle} aria-label={text("Toggle theme", "تغيير المظهر", "Changer le thème")} title={text("Toggle theme", "تغيير المظهر", "Changer le thème")}>{mode === "dark" ? <Sun size={21} /> : <Moon size={21} />}</button>
    <Link className="idea-header-favorites" to="/favorites" aria-label={t("fav.title")} onClick={() => setOpen(false)}><Heart size={20} />{favorites.length > 0 && <small>{favorites.length}</small>}</Link>
    <Link to="/request-quote/new" aria-label={t("quote.title")} onClick={() => setOpen(false)}><FileText size={19} />{quote.length > 0 && <small>{quote.length}</small>}</Link>
    {!insideMenu && <div className="idea-account-navigation" ref={accountPopup}>
    <button type="button" className={session ? "idea-header-account is-signed-in" : "idea-header-account"}
      aria-label={session ? t("nav.account") + " — " + session.name : text("Account options","خيارات الحساب","Options du compte")}
      aria-expanded={accountOpen} aria-controls="idea-header-account-dropdown"
      onClick={() => { setOpen(false); setAccountOpen(v => !v); }}>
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
    {accountOpen && <div id="idea-header-account-dropdown" className="idea-header-account-dropdown" dir={locale === "ar" ? "rtl" : "ltr"}>
      {session ? <Link to={account} onClick={() => setAccountOpen(false)}>{session.role === "admin" ? text("Admin dashboard","لوحة الإدارة","Administration") : session.role === "business" ? text("Company dashboard","لوحة الشركة","Espace entreprise") : t("nav.account")}</Link> : <>
        <Link to="/login" onClick={() => setAccountOpen(false)}>{t("nav.signIn")}</Link>
        <Link to="/register/customer" onClick={() => setAccountOpen(false)}>{text("Create customer account","إنشاء حساب عميل","Créer un compte client")}</Link>
        <Link to="/business/login" onClick={() => setAccountOpen(false)}>{text("Company sign in","دخول الشركات","Connexion entreprise")}</Link>
        <Link to="/admin/login" onClick={() => setAccountOpen(false)}>{text("Admin sign in","دخول الإدارة","Connexion administration")}</Link>
      </>}
    </div>}
    </div>}

  </>;
  return <>
    <header dir="ltr" style={viewportWidth <= 1024 ? {width:viewportWidth,maxWidth:"100vw",marginLeft:0,marginRight:"auto"} : undefined} className={`idea-reference-header${isHome ? " idea-reference-header--home" : ""}${isOverlayRoute ? " idea-reference-header--overlay" : ""}${scrolled ? " is-scrolled" : ""}${open ? " is-menu-open" : ""}`}>
      <div className="idea-reference-header-row" dir="ltr" style={viewportWidth <= 1024 ? {width:viewportWidth,maxWidth:"100%",marginLeft:0,marginRight:"auto"} : undefined}>
        <Link className="idea-reference-logo" to="/" aria-label={text("Home", "الرئيسية", "Accueil")}><IdeaLogo compact /></Link>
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
        <div ref={brandPopup} className="idea-brand-anchor"><NavigationMenu viewport={false} dir="ltr" value={open ? "main" : ""} onValueChange={v => { setOpen(v === "main"); if(v) setAccountOpen(false); }} className="idea-brand-navigation" aria-label={text("Site navigation","قائمة الموقع","Navigation du site")}>
          <NavigationMenuList className="idea-brand-list">
            <NavigationMenuItem value="main">
              <NavigationMenuTrigger showChevron={false} className="idea-menu-btn idea-brand-menu-trigger" aria-label={text("Open site navigation","فتح قائمة الموقع","Ouvrir la navigation")} onPointerMove={e => e.preventDefault()} onPointerLeave={e => e.preventDefault()}><svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M3 5h18M3 10h18M3 15h18M3 20h18" /></svg></NavigationMenuTrigger>
              <NavigationMenuContent id="idea-navigation-drawer" className="idea-navigation-drawer idea-radix-dropdown" dir={locale === "ar" ? "rtl" : "ltr"} onPointerLeave={e => e.preventDefault()} onInteractOutside={e => { if (brandPopup.current?.contains(e.target as Node)) e.preventDefault(); }}>
      <div className="idea-navigation-content">
        <div className="idea-navigation-top"><strong>{text("Menu", "القائمة", "Menu")}</strong><button onClick={() => setOpen(false)} aria-label={text("Close menu", "إغلاق القائمة", "Fermer le menu")}><X size={22} /></button></div>
        <div className="idea-navigation-controls">{controls(true)}</div>
        <form onSubmit={event => { event.preventDefault(); navigate(`/products?q=${encodeURIComponent(q)}`); setOpen(false); }}>
          <input aria-label={t("search.placeholder")} placeholder={t("search.placeholder")} value={q} onChange={event => setQ(event.target.value)} />
          <button type="submit" aria-label={text("Search", "بحث", "Rechercher")}><Search size={20} /></button>
        </form>
        <DiscoveryNavigation onNavigate={() => setOpen(false)} />
        <nav className="idea-navigation-tools">
          <NavigationMenuLink asChild><Link to="/" onClick={() => setOpen(false)}>{text("Home","الرئيسية","Accueil")}</Link></NavigationMenuLink>
          <Link to={session && !["business", "admin"].includes(session.role) ? "/account" : "/register/customer"} onClick={() => setOpen(false)}>{text("Customer account", "حساب اليوزر", "Compte client")}</Link>
          <Link to={session?.role === "business" ? "/business" : "/register/business"} onClick={() => setOpen(false)}>{text("Business account", "حساب الشركات", "Compte entreprise")}</Link>
          <Link to={session?.role === "admin" ? "/admin" : "/admin/login"} onClick={() => setOpen(false)}>{text("Admin access", "دخول الإدارة", "Accès admin")}</Link>
          <Link to="/room-designer/3d" onClick={() => setOpen(false)}>{text("3D Studio", "استوديو ثلاثي الأبعاد", "Studio 3D")}</Link>
          <a href="/ai-room-visualizer/" onClick={() => setOpen(false)}>{t("nav.visualizer")}</a>
          <Link to={account} onClick={() => setOpen(false)}>{session ? t("nav.account") : t("nav.signIn")}</Link>
        </nav>
      </div>
              </NavigationMenuContent>
            </NavigationMenuItem>
          </NavigationMenuList>
        </NavigationMenu></div>
      </div>
    </header>
  </>;
}
