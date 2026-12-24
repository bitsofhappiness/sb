export function renderHomePage(): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Welcome — AI Site Builder</title>
    <link rel="stylesheet" href="/public/styles.css" />
  </head>
  <body>
    <main class="hero">
      <span class="eyebrow">Ready to Build</span>
      <h1>Your AI Site Builder is live on Cloud Run.</h1>
      <p>
        Open the protected Admin Console to describe the website or API you want.
        Every change is planned in chat, verified automatically, committed to your GitHub repository,
        and staged on a preview revision before going live.
      </p>
      <a class="cta" href="/__admin">Open Admin Console</a>
    </main>
  </body>
</html>`;
}
