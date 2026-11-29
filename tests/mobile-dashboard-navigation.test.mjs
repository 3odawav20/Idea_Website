import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const read = p => readFileSync(p, "utf8");
test("company team uses the guarded company workspace rather than reports", () => {
  const app = read("src/app/App.tsx");
  assert.ok(app.includes('path="team" element={<CompanyControlCenter mode="supplier" focusTeam />}'));
  assert.match(app, /ProtectedRoute roles=\{\["business"\]\}/);
  assert.ok(read("src/app/pages/Business.tsx").includes('to: "/business/team"'));
  const center = read("src/app/pages/CompanyControlCenter.tsx");
  assert.ok(center.includes("teamHeading.current.scrollIntoView"));
  assert.ok(center.includes("!loading && !staffError && !members.length"));
});
test("mobile navigation has explicit phone sizing and RTL admin drawer rules", () => {
  const mobile = read("src/styles/mobile-responsive.css");
  assert.ok(mobile.includes("width: auto; max-width: none; inset-inline: 0"));
  const admin = read("src/app/pages/AdminStudio.css");
  assert.ok(admin.includes('.ids-root[dir="rtl"] .ids-sidebar'));
  assert.ok(admin.includes(".ids-sidebar:not(.is-open){visibility:hidden;pointer-events:none}"));
  assert.ok(read("src/app/pages/AdminStudio.tsx").includes('aria-controls="idea-admin-navigation" aria-expanded={menu}'));
});
