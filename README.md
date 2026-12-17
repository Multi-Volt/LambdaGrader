# LambdaGrader λ

A large part of this project was written with AI programming tools. The tests, the security review
and the source are here so you can check the result yourself.

LambdaGrader is a free bubble-sheet (OMR) grader for paper multiple-choice exams. It prints the
sheets, reads the scanned sheets, scores them, and exports the grades. It runs in a web browser on
your own computer. Rosters, answer keys, scans and scores are not sent anywhere. There is no
server, no account and no upload, and the page blocks connections to other sites.

## Scope

**What it grades.** Multiple-choice questions answered on its own printed bubble sheets: one
correct answer, either of several answers, and select-all-that-apply with all-or-nothing or
partial credit. Up to 255 questions with 2 to 8 choices on one sheet, and up to 400 students.

**What it does not grade.** It does not read handwriting and does not grade free-response or
short-answer questions. If an exam has written questions, you grade those by hand and type each
student's points in the review screen. LambdaGrader adds them to the bubble score and includes
them in the exports. It also cannot read other vendors' answer sheets, like Scantron forms.

**What is and is not new.** Bubble-sheet grading is an old, solved problem. Commercial tools like
Scantron, ZipGrade, GradeCam and Remark OMR, and open-source ones like FormScanner and OMRChecker,
already do it well. LambdaGrader does not claim a new grading method. It combines a few things
that are useful for one teacher with an ordinary printer and copier:

- It needs no installation, account or server, works offline, and is tested to send no data off
  the computer.
- Each printed sheet encodes its own layout in an error-correcting code along the top edge, so a
  sheet printed with other settings is detected and still read.
- Personalised sheets carry an error-corrected student code, so students whose name.# numbers
  repeat, like `smith.12` and `jones.12`, are still told apart.
- Every sheet can be checked, corrected, flagged, re-read or rescanned on its own.

## Features

- **Prints bubble sheets.** Blank sheets, or personalised ones with each student's name and
  name.# filled in.
- **Name.# IDs.** Student IDs like `smith.12`, where the number after the dot can repeat.
- **Plain-text answer key.** Type `1. B`, `2. D` or just `BDACE`. Set points, accept several
  answers, add select-all-that-apply questions, and make questions free or dropped.
- **Reads scanned PDFs and phone photos.** Every page is read, matched to a student and scored.
- **Per-sheet review.** Fix a misread bubble by clicking it. Pick the student by hand. Flag a sheet
  for follow-up with a note. Delete single sheets with undo. Re-read a sheet with a new
  sensitivity, or rescan just the pages that went wrong.
- **Written-answer points.** Grade written questions by hand and enter the points per sheet.
- **Exports.** A results CSV with every answer, a gradebook CSV for the full roster, and an item
  analysis. The results screen shows summary numbers and the score distribution.
- **Locked backups.** Back up all data to a file encrypted with a passphrase, or as plain JSON.
- **Works offline.** All libraries are bundled. You can also open `index.html` straight from disk,
  or run a signed release copy.

## Using it

| Step | Tab | What you do |
|---|---|---|
| 1 | Exam | Name the exam. Set the number of questions, the choices, how many digits the name.# numbers need, and how select-all questions are scored. |
| 2 | Students | Paste or load a roster CSV (`name.#,name,section`). Emails like `smith.12@school.edu` are trimmed to `smith.12`. |
| 3 | Answer key | Type the key. The preview shows what will be scored. |
| 4 | Bubble sheets | Generate a PDF and print it. |
| 5 | Scan and grade | Scan the completed sheets to a PDF and drop the file in. |
| 6 | Results | Check the flagged sheets, fix or rescan single ones, then download the CSVs. |

You can also fill in a bubble sheet as the key, scan it, and click **Use as answer key** in the
review screen.

### Working with single sheets

The Results tab lists one row per scanned sheet. Use the search box and the filters (all, to
check, flagged by you, no student) to find sheets. Tick the box on one or more rows to show the
action bar:

| Action | What it does |
|---|---|
| Flag | Marks the sheets for follow-up. Flags show in the list, the filter and the CSV. A flag from the review screen can carry a note. |
| Clear flag | Removes your flag. |
| Re-read | Reads the sheets again from the stored scan, using the current mark sensitivity and key. Sheets you corrected by hand are kept unless you agree to drop the corrections. |
| Rescan | Opens the file chooser. Scan only those pages again. Each new page replaces the chosen sheet for the same student, or the next chosen sheet in order. Written-answer points carry over. |
| Delete | Removes the sheets. **Undo** in the message brings them back. |

The review screen has the same actions for one sheet. Use the arrow keys to move between sheets,
and press N to jump to the next sheet that needs checking.

To have every new scan replace a student's earlier sheet, tick **When a new sheet matches a
student who already has one, replace the older sheet** on the Scan and grade tab. It only acts on
a firm match from the sheet code or a unique name.# number.

### Answer key format

```text
1. A            one correct answer
2) c            case and punctuation don't matter
3 B 2           worth 2 points (default 1)
4 A/C           either A or C is accepted (A,C works too)
5 ACD           select all that apply: A, C and D must all be marked
6 A+C 2 partial select all, 2 points, partial credit
7 BD exact      select all, all or nothing
8 *             free: everyone gets credit
9 -             dropped: not scored
# comments start with a hash

ABCDA DCBAB     unnumbered letters continue from the last question
[ACD] B [A/C]   [..] groups, * and - work here too
```

Enter the key before scanning. On select-all questions the reader then keeps every mark instead
of treating extra marks as mistakes. If you add or change the key later, select the sheets on the
Results tab and click **Re-read**.

See [`samples/answer-key.txt`](samples/answer-key.txt) and [`samples/roster.csv`](samples/roster.csv).

### Scoring rules

- A normal question scores if exactly one bubble is marked and the key accepts that letter. A
  blank answer, or more than one mark, scores 0. Double marks are flagged for review.
- A select-all question scores in full only if exactly the right set of bubbles is marked. With
  partial credit it earns (right marks − wrong marks) ÷ number of right answers of its points,
  and never less than zero. If the key is `ACD` and the student marks `A C E`, that is
  (2 − 1) ÷ 3 = ⅓.
- If one mark is much darker than another, the lighter one is treated as an erasure. The darker
  mark is used and the question is flagged.
- Written-answer points are added to the bubble score. The points possible are the key's total
  plus the written-answer points set on the Exam tab.
- **Total points** on the Exam tab, when set, replaces the points possible. Anything above it is
  extra credit.
- Changing the key re-scores every sheet at once.

### Matching sheets to students

A sheet is matched to a student in this order:

1. A student you picked by hand in the review screen.
2. The code strip along the bottom edge. Only personalised sheets carry one. The code is unique per
   student and error-corrected.
3. The bubbled name.# number.

If the number fits more than one student, like `smith.3` and `jones.3` on a blank sheet, the sheet
is flagged. The review screen lists the possible students, and you can search the whole roster.
Personalised sheets never have this problem.

Each student's code is kept in the roster, so edit students instead of deleting and re-adding them
after personalised sheets are printed.

### Printing and scanning

- Print single-sided. Actual size and fit to page both work.
- Don't write on or near the four black corner squares or the small squares along the top edge.
- Scan at 200 to 300 dpi, in grayscale or color. Most copiers with a document feeder can scan a
  stack into one PDF.
- Upside-down pages are detected and turned.
- A sheet printed with different settings is detected from the code along its top edge.

## Privacy and storage

- All processing runs in JavaScript in your browser tab.
- Rosters, keys and results are saved in the browser's `localStorage` on this computer.
- Scan images are saved in the browser's IndexedDB, so you can review and re-read sheets after
  closing the tab. On a shared computer, set **Exam → Scan images** to **Keep only until this
  tab closes**, or click **Delete stored scan images**.
- **Erase everything** removes the roster, exams, results and scan images from this browser.
- **Back up all data** saves a `.json` file. With a passphrase the file is encrypted. Backups do
  not include scan images.

## Security review

This section records a security review of LambdaGrader 2.0, done in November 2026 with an AI
coding assistant and checked by the automated tests in `tests/security.py`. It is not an
independent audit. Each finding below names the test that checks it, and the tests run on every
change through GitHub Actions.

Running in a browser does not make an app secure by itself. A web page can send data anywhere,
load code from anywhere and be shown inside another site, unless it is built to prevent that. The
review below lists what could go wrong and what stops it.

### What is protected

| Asset | Where it lives | Why it matters |
|---|---|---|
| Student names, name.# IDs and sections | `localStorage`, backups, CSV exports | Personal information about students, often protected by FERPA or GDPR |
| Scan images | IndexedDB, memory | Handwriting and the printed name on each sheet |
| Answers and scores | `localStorage`, backups, CSV exports | Student records |
| Answer keys | `localStorage`, backups | Leaking a key before an exam lets students cheat |

### Trust boundaries

- **The code.** The HTML, CSS and JavaScript served from GitHub Pages or from a release zip.
  Everything else depends on this code being the code in this repository.
- **The browser.** The tab's sandbox, the same-origin rule and the Content Security Policy.
- **Files you open.** Scanned PDFs, photos, roster CSVs, key text files and backup files. Any of
  them could be crafted by someone else.
- **Files you save.** CSV exports and backups leave the browser and are opened by other software.
- **The computer.** Other people and programs with access to the browser profile.

### Findings and controls

| # | Threat | Control | Checked by |
|---|---|---|---|
| S1 | App code or a library sends data to another site | The Content Security Policy is `default-src 'none'` and allows connections, images and scripts only from the app itself. The code has no `fetch`, `XMLHttpRequest`, `WebSocket` or beacon calls. | `security.py`: CSP rules, a blocked `fetch` and image request, a scan of every JS file. `e2e.py`: the full workflow makes no request outside localhost. |
| S2 | Script injection through a student name, exam title, key or backup (XSS) | All text is escaped before it is placed in the page. The CSP forbids inline scripts, inline styles, `eval` and `new Function`, so injected markup cannot run even if escaping failed. | `security.py`: hostile names, titles and keys in every tab; injected inline script and `eval` are blocked. |
| S3 | A crafted backup file | Restore checks every field: types, lengths, allowed characters for IDs, number ranges and allowed values. Unknown fields are dropped. Backups from a newer version are refused. | `unit.js`: hostile values are coerced or dropped. `security.py`: a hostile backup restores without markup or script. |
| S4 | A crafted PDF exploits pdf.js | pdf.js runs with `isEvalSupported: false` and with XFA off, which blocks CVE-2024-4367, the known code execution bug in pdf.js 3.x. The CSP also blocks `eval`. PDFs are parsed in a Web Worker. | `security.py` checks the options. |
| S5 | A student name runs as a formula when a CSV opens in Excel or Sheets (CSV injection) | Text cells that start with `=`, `+`, `-`, `@`, tab or carriage return get a leading apostrophe. Numbers are left alone. | `unit.js` and `security.py` |
| S6 | A backup file is lost or shared | Backups can be locked with a passphrase: AES-256-GCM with a key from PBKDF2-SHA-256 at 600,000 rounds, a random salt and a random IV for each file. A wrong passphrase or a changed file is rejected. | `unit.js`: round trip, wrong passphrase, tampering, no names in the file. `security.py`: the same through the UI. |
| S7 | Another site shows the app in a frame and tricks clicks (clickjacking) | The app refuses to run inside a frame. A meta tag cannot set `frame-ancestors`, and GitHub Pages cannot send headers, so this is done in code. | `security.py` |
| S8 | A changed copy of a bundled library | `vendor/SHA256SUMS` lists the hash of each library and model file. `vendor/SOURCES` lists where each came from (npm, and the Hugging Face model at a fixed revision). CI checks that each file is byte-identical to its release. | `security.py` with `VERIFY_UPSTREAM=1` |
| S15 | Handwritten names sent away to be read | The optional handwriting reader (off by default) runs a vendored TrOCR model with ONNX Runtime in the page. Remote models are turned off and the CSP still allows connections only to the app itself. The CSP adds `'wasm-unsafe-eval'`, which lets the page compile WebAssembly but still forbids `eval` and `new Function`. | `security.py`: CSP rules, eval still blocked, model path is local. |
| S9 | Known flaws in bundled libraries | jsPDF was upgraded from 2.5.1, which has published advisories, to 4.2.1, the current release. pdf.js stays on 3.11.174, see S4 and the residual risks. | `security.py`, `e2e.py` |
| S10 | Someone else on the same computer reads student data | Data stays in this browser profile. Scan images can be kept for the session only. **Erase everything** removes all data and images. | `security.py`: erase leaves no roster and no images. |
| S11 | The address of a page leaks to other sites | `Referrer-Policy: no-referrer`. The one outside link opens with `noopener noreferrer`. | `security.py` |
| S12 | A tampered build on the website or in a download | Pages deploys and releases run only after every test passes. Releases are zipped with a `SHA256SUMS` file and get a signed build provenance attestation. See [Verifying a release](#verifying-a-release). | `release.yml` |
| S13 | A compromised GitHub Action in the build | Every action is pinned to a full commit SHA. Workflows get read-only permissions except where a job needs more. Dependabot proposes updates. | `.github/workflows/`, `.github/dependabot.yml` |
| S14 | Lost work when the tab closes | Changes are saved within 250 ms and written right away when the tab is hidden or closed. Storage errors show a message asking for a backup. | `e2e.py`: a flag set just before a reload is kept. |

### Residual risks

These are not fully solved. Each has a way to reduce it.

- **Browser extensions.** An extension with access to all sites can read the page and its storage.
  The CSP does not apply to extensions. Use a browser profile without extensions for grading.
- **Data at rest is not encrypted by the app.** `localStorage` and IndexedDB are files in the
  browser profile, readable by anyone who can log in as you or read your disk. Use full-disk
  encryption and a locked account, and use **Erase everything** on shared computers.
- **Whoever controls the hosting controls the code.** If this GitHub account or repository were
  taken over, a changed version could be published. A CSP in the page cannot stop the page itself
  from navigating to another site with data in the address. To remove this risk, download a
  release, [verify it](#verifying-a-release), and run it from disk.
- **pdf.js 3.11.174 is not the newest pdf.js.** Versions 4 and later ship only as ES modules, which
  browsers refuse to load from a file opened from disk, and opening from disk is the most private
  way to run the app. The one known code execution bug in this version, CVE-2024-4367, is blocked
  by S4. Check this choice at every release.
- **The reader can misread a sheet.** Faint marks, erasures and damaged sheets are flagged. A
  teacher should look at every flagged sheet before grades are final. The e2e test reads 400 of
  400 answers correctly on a simulated poor scan, but real scans vary.
- **Locked backups are only as strong as the passphrase.** PBKDF2 slows guessing, but it does not
  save a short or reused passphrase.

### Why a web page and not a signed desktop program

A desktop program can be signed, but signing only proves who built it. It says nothing about what
the program does, and a desktop program can read your files and use the network by default. A
browser tab cannot read any file you do not choose, and this page's CSP forbids it to connect to
other sites. Those limits come from the browser, not from trusting the app.

LambdaGrader gets the same "who built it" guarantee in another way. Each release is a zip of the
plain, readable source with a build provenance attestation signed through Sigstore. It proves that
GitHub Actions built the zip from a named commit of this repository, after the tests passed. You
can check it with one command and then run the files offline from disk. Unlike a compiled
program, the code you run is the code you can read.

It also runs on school computers where installing software is not allowed, including
Chromebooks. A packaged desktop build, for example with Tauri, is possible later from the same
files if a school needs an installer.

### Verifying a release

1. Download `lambdagrader-vX.Y.Z.zip` from the [releases page](https://github.com/Multi-Volt/LambdaGrader/releases).
2. Check the signature with the [GitHub CLI](https://cli.github.com/):
   ```bash
   gh attestation verify lambdagrader-vX.Y.Z.zip --repo Multi-Volt/LambdaGrader
   ```
3. Unzip it and check that no file was changed:
   ```bash
   cd lambdagrader-vX.Y.Z && sha256sum -c SHA256SUMS
   ```
4. Open `index.html` in your browser. It works with no network connection.

### Reporting a problem

See [SECURITY.md](SECURITY.md). Please report security problems privately, not in a public issue.

## Hosting on GitHub Pages

1. Create a repository on GitHub and push this folder.
2. In the repository, open **Settings → Pages → Build and deployment → Source** and choose
   **GitHub Actions**. `.github/workflows/pages.yml` runs the tests and then publishes the site on
   every push to `main`.
3. The site appears at `https://<you>.github.io/<repository>/`.

To run it locally, open `index.html`, or serve the folder with `python3 -m http.server`.

## How the reader works

`js/omr.js` does the following for each page:

1. Renders the page with pdf.js at about 200 dpi and converts it to grayscale.
2. Applies an adaptive threshold, then finds the four solid corner squares with connected-component
   analysis. The squares are filtered by size, squareness and fill.
3. Fits a perspective transform from sheet coordinates in millimetres to image pixels. This
   corrects skew, scaling and rotation.
4. Reads the layout code along the top edge: 32 small squares that form an error-correcting BCH
   code. Each square is compared with the paper next to it, so shadows and uneven light cancel
   out. The reader also tries small shifts, tilts and bows of the row to follow a warped page, and
   decodes softly, so a few smudged or cut-off squares are corrected. It accepts a result only if
   it fits closely and no other layout comes close. Otherwise it tries the page turned 180°, then
   falls back to the exam settings with a warning. The student code strip along the bottom edge
   is read the same way. Sheets printed with the older 17-bit code are still read. A corner square
   that is cut off is rebuilt from the other three, with a warning.
5. Measures how dark the inside of each bubble is, scaled between the paper white and the
   corner-square black.
6. Picks a per-page threshold with Otsu's method, kept between 0.30 and 0.60, and applies the
   marking rules. The **Mark sensitivity** setting can override the threshold.

The bubble measurements are stored with each scan, so a sheet can be re-read with a new threshold
or key without scanning it again.

The sheet geometry lives in `js/layout.js`. The PDF generator (`js/sheet.js`) and the reader share
it, so the two always agree.

```
index.html          app shell: 6 tabs, review dialog, passphrase dialog
css/style.css
js/layout.js        sheet geometry and layout codes
js/sheet.js         bubble sheet PDF generator (jsPDF)
js/omr.js           image processing and mark reading
js/handwriting.js   optional handwritten-name reading and roster matching (runs locally)
js/grading.js       answer key parser, scoring, CSV
js/store.js         saved data: validation, versions and migrations
js/scanstore.js     scan images in IndexedDB
js/backup.js        backup files, optional AES-256-GCM encryption
js/app.js           user interface
vendor/             pdf.js 3.11.174, jsPDF 4.2.1, transformers.js 3.8.1 and the TrOCR-small handwriting model,
                    unmodified, with SHA256SUMS and SOURCES
tests/              unit, security and end-to-end tests
```

## Saved data and compatibility

The saved data carries a version number, now 2. When the format changes, a migration step in
`js/store.js` upgrades older data and older backups when they load, so old backups keep working.
A backup made by a newer version is refused with a message, instead of being half-read. Printed
sheets carry their own layout code, so sheets printed by older versions are still read.

To change the format, add a field with a safe default in `cleanExam` or `cleanResult`, bump
`SCHEMA`, and add a step to `MIGRATIONS`. The unit tests check that every version has a step.

## Tests

The tests run in headless Chromium through Playwright. GitHub Actions runs all of them on every
pull request and before every deploy and release (`.github/workflows/tests.yml`).

```bash
pip install -r tests/requirements.txt && python -m playwright install chromium
python tests/run_unit.py           # key parsing, scoring, CSV, layout codes, saved data, encryption
python tests/security.py           # the checks in the security review
python tests/e2e.py                # the whole workflow on a 40-question exam
NQ=120 python tests/e2e.py         # the same on a full 120-question sheet
VERIFY_UPSTREAM=1 python tests/security.py   # also compare vendor files with npm (needs network)
```

The end-to-end test creates personalised and blank sheets and fills them the way students do,
with blanks, double marks and an erasure. It simulates a poor scan with skew, blur, noise, uneven
light, one page upside down and one printed at 93%. It grades the scan, compares every answer and
every student match, then flags a sheet, deletes two and undoes it, reloads and re-reads a sheet
from its stored image, and rescans two pages to replace their sheets. Every test fails if the page
makes a request outside localhost or triggers a CSP violation.

## Credits

The interface follows the [unslop](https://github.com/heydamir/unslop) design rules by Damir
Sokolovsky (CC BY 4.0).

## License

MIT. Bundled libraries: [pdf.js](https://github.com/mozilla/pdf.js) (Apache-2.0) and
[jsPDF](https://github.com/parallax/jsPDF) (MIT).
