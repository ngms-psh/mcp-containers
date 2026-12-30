// The sites a person can log in to. The addresses are fixed here, and nobody who calls can add one.
export const SERVICES = {
  sundhed: {
    // What the button "Log på" on sundhed.dk opens.
    start: "https://www.sundhed.dk/login/unsecure/logon.ashx?ReturnUrl=/borger/min-side/",
    allowed: ["sundhed.dk", "nemlog-in.dk", "mitid.dk"],
    mitid: "nemlog-in.mitid.dk", // the only address where anything is typed
    named: /log på hos sundhed\.dk(?![\w.-])/i, // what MitID must say before anything is typed
    // NemLog-in shows a button before MitID.
    before: "#mitIDConfirmation",
    home: "www.sundhed.dk",
    /** Asks the site itself, from its own page. */
    loggedIn: (page) =>
      page.evaluate(async () => {
        const answer = await fetch("/api/login/isloggedin", { headers: { Accept: "application/json" } });
        return answer.ok && (await answer.json()).IsLoggedIn === true;
      }),
    logOff: /^log (af|ud)$/i,
  },
};
