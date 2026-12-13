/* Device-only appearance preference. Never reads or writes authentication data. */
(function () {
  "use strict";
  const key = "mg_driver_appearance";
  const root = document.documentElement;
  const valid = value => value === "graphite" || value === "original";
  function read() {
    try {
      const value = document.cookie.split(";").map(part => part.trim()).find(part => part.startsWith(key + "="))?.slice(key.length + 1);
      if (valid(value)) return value;
    } catch (_) {}
    try {
      const value = localStorage.getItem(key);
      if (valid(value)) return value;
    } catch (_) {}
    return "original";
  }
  function apply(value) {
    root.setAttribute("data-mg-driver-theme", value);
    document.querySelectorAll('input[name="mgDriverAppearance"]').forEach(input => { input.checked = input.value === value; });
  }
  function choose(value) {
    if (!valid(value)) return;
    // A host-only preference cookie survives the portal's existing sign-out storage cleanup.
    try {
      document.cookie = key + "=" + value + "; Path=/; Max-Age=31536000; SameSite=Lax" + (location.protocol === "https:" ? "; Secure" : "");
    } catch (_) {}
    try { localStorage.setItem(key, value); } catch (_) {}
    apply(value);
    const status = document.getElementById("mgDriverAppearanceStatus");
    if (status) status.textContent = read() === value ? "Appearance saved on this device." : "Appearance changed. Your browser may not save this choice.";
  }
  apply(read());
  document.addEventListener("DOMContentLoaded", () => {
    apply(read());
    const settings = document.getElementById("mgDriverAppearance");
    if (settings) settings.addEventListener("change", event => {
      const input = event.target;
      if (input && input.name === "mgDriverAppearance") choose(input.value);
    });
  });
  window.addEventListener("pageshow", event => { if (event.persisted) apply(read()); });
  window.addEventListener("storage", event => { if (event.key === key) apply(read()); });
})();