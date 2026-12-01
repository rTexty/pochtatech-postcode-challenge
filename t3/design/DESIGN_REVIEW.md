# Почта Премиум · visual exploration

**Recommendation: the revised B.** The owner preferred B's product structure and asked for recognizable Russian Post identity. B now combines that task flow with the official wordmark, Golos, Digital Blue and postal-label composition. C remains the boldest independent exploration; A offers the most editorial tone. The owner has not yet approved the revised execution.

Open the [comparison gallery](index.html). It compares equivalent browser screenshots and switches between first render, first refinement and final. Click any image for full resolution. [Launch instructions](README.md).

## Three different systems

| | A · Editorial Premium | B · Russian Post Premium | C · Distinctive Postal Identity |
|---|---|---|---|
| Thesis | Make the ordinary parcel feel considered and personal. | Connect an immediately understandable postal task to the familiar national brand. | Turn the parcel and its route into a memorable graphic language. |
| Identity | Literata + Golos; warm paper, navy and oxide; close object photography. | Official wordmark and product separator; Golos; Digital Blue, sky and white; close packaging photography. | Unbounded + Golos; signal orange, warm paper and black; looping paper tape. |
| Composition | Editorial hero, ruled benefit ledger, a working storage example. | Full-width blue campaign and photograph; a shipping-label task surface, flat parcel queue and membership below. | Oversized poster headline; object in the lower foreground; open route sheet. |
| Navigation | Restrained masthead and household filters. | Desktop navigation rail; mobile bottom navigation. | Horizontal masthead, inline filters and a subscription jump link. |
| Main weakness | The split hero is familiar; the member home is less compact. | Less independent visual novelty than C; the label treatment still needs testing with longer recipient and branch names. | Wide, heavy display type competes with utility text and needs restraint on denser screens. |

The initial B and C layouts converged too closely on a featured card plus subscription sidebar. Those versions were rejected. B was rebuilt around a navigation rail and a flat task queue; C became a route sheet. B's distant still life was replaced with a closer photograph. All earlier checkpoints remain in the archive.

The owner's later B revision replaces the independent green/lime identity with Russian Post's actual brand language. The [previous B source and assets](comparison/archive/B-before-postal-identity.zip) and [previous final screenshots](screenshots/B/06-before-postal-identity/) are preserved. Blue tape and address-label alignment are authored interpretations; the master wordmark is the official unmodified SVG.

## Evaluation of the rendered output

These are design judgments, not user-research results or numerical benchmarks.

| Criterion | A | B | C |
|---|---|---|---|
| Visual originality | Moderate; distinctive type pairing | Moderate; a deliberate extension of an established brand | Strongest independent graphic identity |
| Typography | Expressive editorial hierarchy | Most consistent utility hierarchy | Most memorable, also the heaviest |
| Composition | Varied editorial rhythm | Clearest separation of campaign and everyday tasks | Strong poster and continuous parcel route |
| Product identity | Human and considered | Strongest direct recognition of Russian Post | Unmistakably object- and destination-led |
| Consumer desirability | Warm and composed | Most immediately approachable | Bold; audience response remains untested |
| Information hierarchy | Clear, with more reading | Best current-task emphasis | Clear dates; large headings take attention |
| Component craftsmanship | Precise rules and restrained controls | Most coherent interactive controls | Direct, simple controls with little chrome |
| Responsive quality | Good; small secondary labels remain | Good; lower benefits require scrolling | Good; long display titles need continued care |
| Resistance to generic AI styling | Strong, despite familiar hero | Postal-label hierarchy and specific brand materials; some conventional controls | Strongest; avoids the dashboard-card pattern |
| Commercial accuracy | Approved fixture terms | Approved fixture terms | Approved fixture terms |
| Product usability | Working local task journey | Strongest everyday navigation | Fast overview; limited navigation depth |

## Reference and fidelity check

The supplied repository images were inspected, but no supplied Revolut screenshots were found. The live Revolut homepage returned a browser challenge. Four official **2023 Revolut 10** images were inspected instead; they are historical references, not evidence of the current site. [Reference map and sources](references/REFERENCE_MAP.md).

For the B revision, the [current official Russian Post brand page](https://www.pochta.ru/company/logo), its wordmark and logobook were also inspected. The complete product lockup, palette and typography are grounded in those materials. This local concept is not presented as an officially approved identity.

Generated concepts and actual browser captures were compared visually for **layout, typography, palette, image crop, copy, controls and mobile hierarchy**. Large focal type, quiet utility controls and deliberate image scale transfer from the references. Financial balances, banking cards and decorative dashboard statistics do not.

The live versions deliberately replace inaccurate generated wording with the shared fixture: Home 29 ₽ per month; Business 900 ₽ for the first location and 450 ₽ for each additional; ordinary postal services charged separately. Storage is one eligible extension of up to seven days per paid month. Packaging is one eligible 2 ₽ discount. Pickup reservation depends on spare capacity and carries no queue priority. Generated brand marks and screen text are not shipped as image-based UI. C uses a blank-label parcel asset instead of the mockup's printed label; B uses a separate close photographic asset to match its final composition.

## Evidence and boundary

Each concept preserves `00-initial`, `01-refined` and `final` captures, plus additional meaningful checkpoints. Final screens cover 1440×1000, 390×844, full-page landings and 1920×1080 member homes. Capture manifests record dimensions, overflow, runtime errors, broken images and external resources. Concept-specific evidence and remaining weaknesses: [A](concepts/A/REVIEW.md), [B](concepts/B/REVIEW.md), [C](concepts/C/REVIEW.md).

Playwright drove a real installed Chromium headless shell because Browser/IAB and the Chrome connector were unavailable. Screenshots were opened and visually inspected. All **16 checks passed**, and the TypeScript/Vite build passed. Journey checks cover filters, details, confirmation, one-use allowance, keyboard focus and fallback states. Gallery and archive checks also verify all 68 recorded original implementation files remain byte-for-byte unchanged.

All operations are local simulations. The three concepts do not connect to the production backend. Real devices, Safari/Firefox, a formal accessibility audit and real customer comprehension have not been assessed. The selected direction will still need validation with longer content and more parcels before expanding the product.
# Product realignment · latest delivery

The newer ecosystem experience is available at `/ecosystem/`; its [before/after comparison](/comparison/realignment.html) and [source reconciliation](REALIGNMENT.md) supersede the earlier visual exploration as the main product demonstration. A/B/C below remain preserved candidates, not removed or retroactively approved designs.

The revision retains Russian Post's Golos, official wordmark, blue and paper palette while changing the architecture: member comparison and lifecycle, a quiet-month family/postcard journey, C2C preparation, corporate return-to-invoice processing, collection flexibility and economic sensitivity. The strongest improvement is the corporate chain from physical inspection to a separately explained charge. The consumer home is still deliberately calm; the broader ecosystem lives in focused task spaces.

The current recommendation is to evaluate this connected experience, with the source conflicts visible, before choosing a winning visual direction. Remaining gaps are commercial/operational as well as visual: the one-off package contract, real capacity and identity, printing/delivery, merchant payments and EDI; the frontend has one return fixture and a small dated calculator. No universal profitability, nationwide availability or production readiness is claimed. Actual screenshots were inspected; mobile heading/hero proportions were refined. The image-path hook finding was fixed with concrete screenshot sources; no ignore or suppression was used.

