# Kaboo Online

A private website for playing Kaboo with 2 to 6 people. Free to run.

## Put it online (one time)

1. Make a free account at github.com and create a new repository called kaboo.
2. On the repository page choose "uploading an existing file", drag in every file from this folder, and press Commit changes.
3. Make a free account at render.com and sign in with GitHub.
4. Choose New, then Web Service, and pick your kaboo repository.
5. Use these settings:
   * Language: Node
   * Build Command: npm install
   * Start Command: npm start
   * Instance Type: Free
6. Press Deploy. When it finishes, Render shows your web address. That is the link for your team.

## Good to know

* The free plan goes to sleep after 15 minutes with nobody on it. The first visit after that takes about a minute to load.
* Games live in memory. If the site restarts or goes to sleep, games in progress are gone.
* If someone closes the page by accident, they can open the link again on the same phone and get their seat back.
* If someone disappears, the host can open Menu and remove them so the game keeps moving.

## Try it on your own computer

Install Node from nodejs.org, run "node server.js" in this folder, then open http://localhost:3000
