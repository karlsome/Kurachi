// Kurachi server address — the ONE place to change it.
// Every page (via <script src="config.js">) and every Node script in
// scripts/ and tebiki-import/ (via require('../config.js')) reads it from here.
// Comment / uncomment one line to switch everything at once.
(function () {
  const serverURL = "https://kurachi.onrender.com";
  //const serverURL = "http://localhost:3000";
  //const serverURL = "http://192.168.0.20:3000";

  // Browser: pages read window.serverURL.
  // (Wrapped in a function on purpose: a top-level `const serverURL` here would
  //  clash with the `const serverURL` lines in the page scripts and break them.)
  if (typeof window !== "undefined") window.serverURL = serverURL;
  // Node: const { serverURL } = require('../config.js');
  if (typeof module !== "undefined" && module.exports) module.exports = { serverURL };
})();
