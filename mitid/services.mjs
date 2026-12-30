// The sites a person can log in to. The addresses are fixed here, and nobody who calls can add one.
// Can be left out: `before`, the buttons before MitID, each clicked once. `check`, an address that tells whether
// the person is logged in, without which it is enough to be back on `home`. `logOff`, what the button says.
// `starts` has the hosts where a caller may choose the first address, for a site that gives a new one each time.
export const SERVICES = {
  sundhed: {
    // What the button "Log på" on sundhed.dk opens.
    start: "https://www.sundhed.dk/login/unsecure/logon.ashx?ReturnUrl=/borger/min-side/",
    allowed: ["sundhed.dk", "nemlog-in.dk", "mitid.dk"],
    mitid: "nemlog-in.mitid.dk", // the only address where anything is typed
    named: /log på hos sundhed\.dk(?![\w.-])/i, // what MitID must say before anything is typed
    // NemLog-in shows a button before MitID.
    before: ["#mitIDConfirmation"],
    home: "www.sundhed.dk",
    check: { url: "https://www.sundhed.dk/api/login/isloggedin", field: "IsLoggedIn" },
    logOff: ["Log af", "Log ud"],
  },
};
