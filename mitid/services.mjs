// The sites a person can log in to. The addresses are fixed here, and nobody who calls can add one.
// Can be left out: `before`, the buttons before MitID, each clicked once. `check`, a path on `home` that tells whether
// the person is logged in, without which it is enough to be back on `home`. `logOff`, the path on `home` that logs off.
// `way`, the only hosts the login may pass before something is typed, besides `mitid`. Without it: any in `allowed`.
// `name`, what MitID calls the site. It is only for the log, because any page can say anything. The addresses decide.
// `confirm`, a button on MitID's own address that opens the login.
// `home`, without which any allowed address that is not MitID's will do. `start`, when `starts` is there.
// `mitid` with a dot first is any host under it.
// `app`, where the login ends, when that is an address of an app, which a browser can't open. The one-time code in it
// is given to our own app that began the login, and nothing else is.
// `starts` has the hosts where a caller may choose the first address, for a site that gives a new one each time.
// `http`, when the login also works without a browser.
export const SERVICES = {
  sundhed: {
    // What the button "Log på" on sundhed.dk opens.
    start: "https://www.sundhed.dk/login/unsecure/logon.ashx?ReturnUrl=/borger/min-side/",
    allowed: ["sundhed.dk", "nemlog-in.dk", "mitid.dk"],
    mitid: "nemlog-in.mitid.dk", // the only address where anything is typed
    way: ["www.sundhed.dk", "login.sundhed.dk", "login.nemlog-in.dk"],
    name: "Sundhed.dk",
    confirm: "#mitIDConfirmation",
    home: "www.sundhed.dk",
    check: { path: "/api/login/isloggedin", field: "IsLoggedIn" },
    http: true,
    logOff: "/login/unsecure/logout.ashx", // what their own button opens. It goes by login.sundhed.dk and back
  },
  // Digital Post and e-Boks have the same login, which is the one of the e-Boks app. ../digital-post makes the address.
  // The pages have not been seen yet, so there is no `way`. When it has worked once, the log has the way it went.
  eboks: {
    starts: ["gateway.digitalpost.dk"],
    allowed: ["digitalpost.dk", "e-boks.dk", "e-boks.com", "nemlog-in.dk", "mitid.dk"],
    mitid: "nemlog-in.mitid.dk",
    name: "e-Boks",
    confirm: "#mitIDConfirmation",
    app: "eboksdk://ngdpoidc/callback",
  },
  // The consent for Enable Banking. Only their first page has been seen. The rest is a guess, and
  // when it is wrong the login stops, and the log has the host where it did.
  nordea: {
    starts: ["enablebanking.com"], // each consent has its own address
    allowed: ["enablebanking.com", "nordea.dk", "nordea.com", "mitid.dk"],
    mitid: ".mitid.dk", // any of MitID's own, because the name in front is not known
    name: "Nordea",
    before: [
      'button:text-is("Fortsæt godkendelse")',
      ':is(button, a, [role="button"], [role="link"]):text-is("MitID") >> nth=0',
    ],
  },
};
