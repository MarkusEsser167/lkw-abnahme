/*
 * Einstellungen der App – hier anpassen.
 */
window.APP_CONFIG = {
  firma: "WEGO Systembaustoffe GmbH",

  // Privates GitHub-Repo, in dem die Abnahmen gespeichert werden
  // (Zugangs-Token wird pro Gerät in der App unter ⚙ eingetragen, nie hier!)
  dataRepo: "MarkusEsser167/lkw-abnahme-daten",

  // Vordefinierte Empfänger (Buttons auf der Senden-Seite)
  presetEmails: [
    { label: "Logistik", email: "logistik@wego-vti.de" },
    { label: "Hendrik Nijland", email: "hendrik.nijland@wego-vti.de" },
  ],

  /*
   * Automatischer Mailversand über Google Apps Script (wie in der Unfall-App).
   * Code + Anleitung: apps-script/Code.gs bzw. README.md.
   * Hier die Web-App-URL eintragen: "https://script.google.com/macros/s/…/exec"
   * Leer lassen = Versand über das Teilen-Menü / Mailprogramm des Geräts.
   */
  sendEndpoint: "https://script.google.com/macros/s/AKfycbxQskHoHGe_iZwtxz5bSiX0uM0Y83C_MjOdMXQEGlUdzQT90ykKNLKSDTAbJQucdUmlWg/exec",
};
