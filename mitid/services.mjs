// The sites a person can log in to. The addresses are fixed here, and nobody who calls can add one.
// Can be left out: `before`, the buttons before MitID, each clicked once. `check`, a path on `home` that tells whether
// the person is logged in, without which it is enough to be back on `home`. `logOff`, what the button says.
// `home`, without which any allowed address that is not MitID's will do. `start`, when `starts` is there.
// `mitid` with a dot first is any host under it.
// `app`, where the login ends, when that is an address of an app, which a browser can't open. The one-time code in it
// is given to our own app that began the login, and nothing else is.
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
    check: { path: "/api/login/isloggedin", field: "IsLoggedIn" },
    logOff: ["Log af", "Log ud"],
  },
  // Digital Post and e-Boks have the same login, which is the one of the e-Boks app. ../digital-post makes the address.
  // The pages have not been seen yet, and when MitID calls it something else, the login stops.
  eboks: {
    starts: ["gateway.digitalpost.dk"],
    allowed: ["digitalpost.dk", "e-boks.dk", "e-boks.com", "nemlog-in.dk", "mitid.dk"],
    mitid: "nemlog-in.mitid.dk",
    named: /log på hos (e-boks(\.dk)?|digital post)(?!\w|[.-]\w)/i,
    before: ["#mitIDConfirmation"],
    app: "eboksdk://ngdpoidc/callback",
  },
  // The consent for Enable Banking. Only their first page has been seen. The rest is a guess, and
  // when it is wrong the login stops, and the log has the host where it did.
  nordea: {
    starts: ["enablebanking.com"], // each consent has its own address
    allowed: ["enablebanking.com", "nordea.dk", "nordea.com", "mitid.dk"],
    mitid: ".mitid.dk", // any of MitID's own, because the name in front is not known
    named: /log på hos nordea(?!\w|[.-]\w)/i,
    before: [
      'button:text-is("Fortsæt godkendelse")',
      ':is(button, a, [role="button"], [role="link"]):text-is("MitID") >> nth=0',
    ],
  },
};
