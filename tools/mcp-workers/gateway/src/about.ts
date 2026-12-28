// The two pages anyone can open: what this gateway is, and its privacy policy.
// Google asks for both before it lets an OAuth app out of testing, where every
// linked account's grant dies after 7 days. No names or addresses here: Google
// shows the support address on its own consent screen.
//
// The policy has to stay true. Change it with what the gateway stores
// (vaultstore.ts, files/) or with who it hands data to.

import { page } from "./html";

const HOME = `<section class="card">
  <h2>What this is</h2>
  <p>A private gateway that lets its owner's own AI assistants work with the owner's accounts, such as Gmail,
  Google Drive and Google Calendar. An assistant can search and read, prepare drafts, and make the changes its
  owner asks for.</p>
  <p>It is a personal tool, not a public service. Only accounts its owner has listed can sign in.</p>
  <p><a href="/privacy">Privacy policy</a> · <a href="/manage">Sign in</a></p>
</section>`;

const PRIVACY = `<a class="back" href="/">← gateway</a>
<section class="card">
  <h2>Who this covers</h2>
  <p>This gateway is a personal tool. Only accounts its owner has listed can sign in. It has no other users, no
  advertising and no analytics.</p>
</section>
<section class="card">
  <h2>What it uses</h2>
  <p>When you link a Google account, the gateway uses the access you grant on Google's consent screen: email,
  files and calendar events, depending on what you link. It uses them only to carry out what you or an assistant
  you connected ask for.</p>
</section>
<section class="card">
  <h2>What it keeps</h2>
  <ul>
    <li>Your email address, and the access tokens for the accounts you link. The tokens are encrypted.</li>
    <li>A log of the changes assistants asked for: when, which tool, a short excerpt of the request, and which
    assistant. The excerpt can include text from a message or file name.</li>
    <li>Files passed between services, for up to 7 days.</li>
    <li>Copies of files attached to an email draft, until the draft is sent or deleted. They are removed within a day of that.</li>
    <li>Requests waiting for your approval and their outcomes, encrypted, for up to 7 days.</li>
    <li>Your messages, if you connect WhatsApp or SMS.</li>
    <li>Short-lived technical logs of requests, kept by Cloudflare.</li>
  </ul>
  <p>Other content from your Google account passes through and is not stored.</p>
</section>
<section class="card">
  <h2>Who receives it</h2>
  <p>The AI assistants you connect receive what they ask for, under their own providers' terms. The gateway runs on
  Cloudflare, which processes the data to run it. When you ask for a file to be sent to another service you linked,
  that service receives it. Nothing is sold, or shared with anyone else.</p>
  <p>The use of information received from Google APIs will adhere to the
  <a href="https://developers.google.com/terms/api-services-user-data-policy">Google API Services User Data
  Policy</a>, including the Limited Use requirements. The gateway does not use it to train AI models.</p>
</section>
<section class="card">
  <h2>How to remove it</h2>
  <p>Unlink an account on the <a href="/manage">management page</a> to delete its tokens, or remove the gateway's
  access in your <a href="https://myaccount.google.com/connections">Google account</a>. To have everything deleted,
  write to the support address shown on Google's consent screen.</p>
</section>
<p class="hint">Last changed on 28 December 2026.</p>`;

/** The public page at this path, or null if there is none. */
export function publicPage(request: Request, url: URL): Response | null {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  if (url.pathname === "/") return page("gateway", HOME);
  if (url.pathname === "/privacy") return page("gateway — privacy", PRIVACY, { section: "privacy" });
  return null;
}
