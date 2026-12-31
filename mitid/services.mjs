// The sites a person can log in to. The addresses are fixed here, and nobody who calls can add one.
// Can be left out: `before`, the buttons before MitID, each clicked once. `check`, a path on `home` that tells whether
// the person is logged in, without which it is enough to be back on `home`. `logOff`, what the button says.
// `home`, without which any allowed address that is not MitID's will do. `start`, when `starts` is there.
// `mitid` with a dot first is any host under it.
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
