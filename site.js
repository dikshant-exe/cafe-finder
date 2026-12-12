/* Shared behaviour for every page: mobile menu, current year, "delete my data". No tracking. */
(function () {
  "use strict";
  var year = document.getElementById("year");
  if (year) year.textContent = String(new Date().getFullYear());

  var toggle = document.getElementById("navToggle"), nav = document.getElementById("siteNav");
  function setMenu(open) {
    if (!toggle || !nav) return;
    nav.classList.toggle("open", open);
    toggle.setAttribute("aria-expanded", String(open));
    toggle.setAttribute("aria-label", open ? "Close menu" : "Open menu");
  }
  if (toggle && nav) {
    toggle.addEventListener("click", function () { setMenu(toggle.getAttribute("aria-expanded") !== "true"); });
    nav.addEventListener("click", function (e) { if (e.target.closest("a")) setMenu(false); });
    document.addEventListener("keydown", function (e) { if (e.key === "Escape") setMenu(false); });
    window.addEventListener("resize", function () { if (window.innerWidth > 820) setMenu(false); });
  }

  function say(message, error) {
    var box = document.getElementById("toasts");
    if (!box) return;
    var el = document.createElement("div");
    el.className = "toast " + (error ? "toast-error" : "toast-ok");
    el.textContent = (error ? "\u26A0 " : "\u2713 ") + message;
    box.appendChild(el);
    setTimeout(function () { el.remove(); }, 4000);
  }
  function deleteData() {
    try {
      Object.keys(localStorage).filter(function (k) { return k.indexOf("roam-") === 0; }).forEach(function (k) { localStorage.removeItem(k); });
      say("Your saved places and recent searches were deleted from this browser.");
      if (document.getElementById("cafeList")) setTimeout(function () { location.reload(); }, 900);
    } catch (e) {
      say("Your browser blocked access to its storage, so nothing could be deleted.", true);
    }
  }
  ["deleteData", "deleteData2"].forEach(function (id) {
    var b = document.getElementById(id);
    if (b) b.addEventListener("click", deleteData);
  });

  /* Offline shell. Skipped under automated browsers unless a test opts in, so mocked-network tests stay deterministic. */
  if ("serviceWorker" in navigator && window.isSecureContext && (!navigator.webdriver || window.__roamAllowSW)) {
    window.addEventListener("load", function () { navigator.serviceWorker.register("sw.js").catch(function () {}); });
  }
})();
