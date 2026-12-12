---
name: "Nexus RADIUS — Clearline"
description: "A compact RADIUS operations interface with pale blue navigation, white work areas and cobalt controls."
colors:
  accent: "#2454d6"
  accent-dark: "#1c43b0"
  accent-soft: "#e7eeff"
  accent-selected: "#dce7ff"
  accent-hover: "#eef3ff"
  on-accent: "#fff"
  focus: "#2454d6"
  sidebar: "#edf2ff"
  sidebar-text: "#34476e"
  table-head: "#edf2ff"
  pinned: "#f2f6ff"
  bypass: "#6c8fcd"
  canvas: "#f5f7fb"
  surface: "#fff"
  ink: "#182335"
  secondary: "#526176"
  line: "#d6dfe9"
  soft: "#eef2f8"
  control-line: "#748695"
  tooltip: "#182f55"
  scrim: "#18233566"
  success: "#18734d"
  success-soft: "#e9f6ee"
  danger: "#b42332"
  danger-soft: "#fff0f2"
  danger-line: "#d58a94"
  warn: "#8a5b06"
  warn-soft: "#fff4d8"
  warn-line: "#d9b96e"
  warn-fill: "#a96e0a"
typography:
  headline:
    fontFamily: "Manrope, system-ui, sans-serif"
    fontSize: "1.5rem"
    fontWeight: 600
    lineHeight: "2rem"
    letterSpacing: "-0.025em"
  title:
    fontFamily: "Manrope, system-ui, sans-serif"
    fontSize: "1.25rem"
    fontWeight: 600
    lineHeight: "1.75rem"
    letterSpacing: "-0.02em"
  section:
    fontFamily: "Manrope, system-ui, sans-serif"
    fontSize: "1rem"
    fontWeight: 600
    lineHeight: "1.5rem"
  body:
    fontFamily: "Manrope, system-ui, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: "1.25rem"
  label:
    fontFamily: "Manrope, system-ui, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 500
    lineHeight: "1.25rem"
  caption:
    fontFamily: "Manrope, system-ui, sans-serif"
    fontSize: "0.75rem"
    fontWeight: 400
    lineHeight: "1rem"
  button:
    fontFamily: "Manrope, system-ui, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 600
    lineHeight: "1.25rem"
rounded:
  small: "4px"
  control: "6px"
  nested: "8px"
  surface: "12px"
spacing:
  micro: "2px"
  tight: "4px"
  small: "8px"
  panel: "12px"
  workspace: "16px"
  large: "24px"
components:
  button-primary:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.on-accent}"
    typography: "{typography.button}"
    rounded: "{rounded.control}"
    padding: "4px 12px"
    height: "32px"
  button-primary-hover:
    backgroundColor: "{colors.accent-dark}"
  button-secondary:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    typography: "{typography.button}"
    rounded: "{rounded.control}"
    padding: "4px 12px"
    height: "32px"
  button-danger:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.danger}"
    typography: "{typography.button}"
    rounded: "{rounded.control}"
    padding: "4px 12px"
    height: "32px"
  button-quiet:
    backgroundColor: "transparent"
    textColor: "{colors.secondary}"
    typography: "{typography.button}"
    rounded: "{rounded.control}"
    padding: "4px 12px"
    height: "32px"
  input:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    typography: "{typography.body}"
    rounded: "{rounded.control}"
    padding: "4px 8px"
    height: "32px"
  navigation-current:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.on-accent}"
    rounded: "{rounded.nested}"
    padding: "4px 12px"
    height: "36px"
  status-chip:
    backgroundColor: "{colors.soft}"
    textColor: "{colors.secondary}"
    typography: "{typography.caption}"
    rounded: "{rounded.control}"
    padding: "2px 8px"
  panel:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.ink}"
    rounded: "{rounded.surface}"
    padding: "12px"
  settings-tab-selected:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.on-accent}"
    typography: "{typography.button}"
    rounded: "{rounded.control}"
    padding: "4px 12px"
    height: "32px"
---

# Design System: Nexus RADIUS

## Overview

**Creative North Star: "Clearline"**

Clearline is a compact working interface for repeated subscriber, service-policy and prepaid-collection tasks. Pale blue navigation frames white work areas on a cool light ground. Cobalt marks the current destination, selected tabs and primary controls, giving the interface one recognizable selection language.

Manrope, tabular numbers, quiet dividers and bounded table scrolling keep dense records readable. Surfaces stay flat and functional; small movements confirm state, while explicit labels distinguish access, allowance, payment and expiry. The visual system replaces the former charcoal and teal direction without changing the product workflows.

**Key Characteristics:**

- Pale blue navigation, white work areas and cobalt controls.
- Compact desktop density with full mobile and coarse-pointer targets.
- One selected-state language across navigation, tabs and matrix focus.
- Visible operational states, preserved drafts and explicit save recovery.

## Colors

The palette combines a cool light structure with a clear cobalt interaction accent. The frontmatter records the actual custom-property colors in `public/styles.css`.

### Primary

- **Clearline Cobalt** (`accent`, `accent-dark`): primary actions, links and selected navigation or tabs; the deeper tone is the primary-button hover state.
- **Cobalt Tints** (`accent-soft`, `accent-selected`, `accent-hover`): supporting hover, pressed, selection and focused-cell planes. **On Cobalt** (`on-accent`) supplies readable white text. **Focus Cobalt** (`focus`) is the global focus ring.

### Secondary

- **Wayfinding Blue** (`sidebar`, `sidebar-text`): the pale navigation rail and its blue-gray labels. **Table Blue** (`table-head`) and **Pinned Blue** (`pinned`) distinguish table headings and pinned cells. **Bypass Blue** (`bypass`) identifies the bypass series beside chargeable traffic.
- **Operational Green**, **Allowance Amber** and **Action Red** (`success*`, `warn*`, `danger*`): labeled positive, warning and destructive/error states. Their soft fills support badges, notices and inline feedback; line/fill variants remain dedicated to their controls and progress states.

### Neutral

- **Cool Ground** (`canvas`) frames **White Worksurface** (`surface`). **Ink** (`ink`) carries primary content; **Slate** (`secondary`) carries supporting text.
- **Cool Divider** (`line`) separates regions; **Quiet Fill** (`soft`) groups secondary content; **Control Edge** (`control-line`) defines input and secondary-button boundaries.
- **Popup Navy** (`tooltip`) supports help and toast text; the translucent **Scrim** (`scrim`) separates a dialog or mobile panel from the workspace.

**The Clear Selection Rule.** Use cobalt for primary actions and current or selected controls. Keep success, warning and danger in their semantic families, always with readable text.

## Typography

**Body and heading font:** Manrope with `system-ui, sans-serif` fallback. Normal variable weights (400–700) are self-hosted as Latin and Latin Extended WOFF2 files with their OFL licence; `font-display: swap` keeps text available offline and during loading.

**Character:** one calm, geometric family serves the whole interface. The frontmatter's headline, title, section, body, label, caption and button roles correspond to the source text styles. Headline is used by page and Services headings; title by smaller headings and summary values; section by panel headings. Body and label support forms and table rows; caption supports metadata and table headings. Explanatory prose usually stays within 75ch.

Overview and Services metric values use the title size with slightly tighter tracking (−0.025em); financial values reset tracking to zero. The interface uses tabular numbers throughout. Editable mobile inputs rise to (16px/24px) while surrounding text retains its hierarchy.

**The Data First Rule.** Use tabular numbers for operational values. Reserve monospace for network addresses, CIDRs and raw protocol attributes.

## Layout

Desktop has a fixed compact navigation rail (192px), workspace bar (48px minimum) and main padding (16px). Ordinary content is centered up to (1680px). At widths of (900px) and below, navigation becomes an accessible fixed panel (272px maximum width, constrained to the viewport) with an overlay and visible close control. Phone content uses (12px) padding. Dashboard content stacks below the wider desktop layout.

The shared rhythm is tight: table cells use (4px 8px), panel content uses (12px), and forms use (8px 12px) gaps. Desktop controls and primary actions are (32px) minimum height, small actions (28px), and matrix controls (32px). Mobile and coarse-pointer controls retain (44px) targets. Supplementary help triggers are (24px) on desktop and (32px) for touch. These sizes apply across Overview, subscribers, resellers, billing, sessions, Network, quota bypass and every Services view.

Overview retains twelve operational values in six related pairs: Online/Offline, Active/Inactive, Stopped/Expiring soon, Unpaid invoices/Income, New this month/Total, and Resellers/Outstanding balance. Each bordered group retains two metric columns. The layout uses three groups per row, two at (1040px) and below, and one at (560px) and below. Reseller views omit administrator-only reseller totals; currency totals occupy separate lines.

The Table editor uses the full available workspace width and remaining window height. A scoped flex layout allocates space after heading, search, global actions, tabs and footer. The matrix owns both scroll axes; short/narrow windows and open creation forms fall back to main-content scrolling with a sticky global Save bar. Hidden groups must never widen the document.

The Service column stays pinned left at (200px) desktop and (160px) mobile. A fixed-layout colgroup and the matrix width allocator divide the remaining space among active setting columns; minimum widths preserve inputs and allow internal scrolling. Shared-limit columns each keep a (320px) minimum. Header sizing and control scroll offsets stay aligned. Resizing updates width attributes without replacing draft controls.

## Elevation & Depth

Working surfaces are flat: white fills, full cool borders and pale blue table context establish hierarchy. Only transient help and toast feedback use the shared popup shadow (`0 8px 24px #18233522`). Dialogs and mobile navigation use the scrim to separate the active layer.

**The Flat Worksurface Rule.** Separate working regions with white fill, cool borders and pale blue context. Reserve the popup shadow for transient help and feedback.

State transitions use the source easing (`cubic-bezier(.22,1,.36,1)`) and duration (300ms). Buttons move down (1px) on activation; toast entry moves up from (8px). Reduced-motion preferences remove animation and transitions. Motion confirms control state and never carries operational meaning by itself.

## Shapes

Bordered working panels, summary surfaces and dialogs use the surface radius. Nested content, navigation items, notices and help popups use the nested radius; controls, tabs and status badges use the control radius. Small bars and compact sorting controls use the small radius. The frontmatter records these four observed steps. Borders are normally (1px); icons are small, consistent inline SVG geometry. The brand mark is a simple initial, with no raster imagery required by this system.

## Components

### Buttons

Compact and explicit. Primary actions have cobalt fill and white text; secondary actions have a white fill and visible control edge. Danger actions use red text and a red edge with a soft red hover. Quiet actions remove the edge and use supporting text. Shared padding and minimum height come from the component tokens; small actions use (4px 8px). Hover changes the fill; disabled controls reduce opacity and lose the pointer cursor. Busy controls use a wait cursor. Global focus is a visible cobalt outline (3px with 3px offset); selected cobalt controls use a white inset focus outline so selection and keyboard focus remain distinguishable.

### Chips

Readable, compact state labels. Neutral badges use Quiet Fill and Slate; success, warning and danger badges use their paired semantic foreground and soft fill. A badge never replaces the state name. Environment labels distinguish demonstration data from a live workspace.

### Cards / Containers

White, fully bordered working regions with surface-radius corners and compact panel padding. Panel headings, content and footer remain visibly related; footer and toolbar dividers separate actions from records. Overview metric links use a restrained cobalt-tint hover and visible keyboard focus. Metric help controls are siblings of links, never nested buttons.

### Inputs / Fields

Native inputs, selects, textareas and checkboxes retain keyboard behavior. White fields have a visible Control Edge, control-radius corners and compact padding. Hover shifts the edge to cobalt; focus remains visible. Readonly and disabled fields use Quiet Fill and supporting text. Numeric matrix fields align right and omit pointer spinners; labeled checkbox memberships remain readable. Raw ordered attributes use an expandable multiline field (96px minimum) and monospace. Forms wrap or stack on narrow screens without reducing target sizes.

### Navigation

Pale blue rail, blue-gray default labels, pale selected hover and a solid cobalt current page. The Services disclosure group contains List services, Service reseller, Static IP, Static price, Service distribution, List counters, Adjust bandwidth and Traffic queues. Add service and Table editor are actions on the Services page. Navigation scrolls within the rail; the account area remains available. The mobile panel uses the same destination and selection language.

### Services workspace

List services uses a searchable six-column table without an Edit-action column. Selecting a service name opens Info/Quota. Info pairs the main form and complete base-profile controls with a preview/actions area; Quota contains Daily, Monthly, Free time, Refills and Daily counter sub-tabs. Tab controls have explicit labels and keyboard navigation. In-session drafts survive tab changes; switching tabs never saves. Each section keeps its own save feedback and conflict state.

Every list-row speed is a disclosure control for a full-width, read-only shaping region beneath that row. A labeled selector chooses saved base or daily profiles; enabled monthly profiles load on demand with explicit loading, error and retry states. The region exposes basic rates, group speed/flow cap/queue, shared membership, network defaults and ordered attributes. Unset queues say NAS default. Search retains open/selected state; Escape closes and refocuses the speed control. Help distinguishes saved configuration from subscriber-specific effective usage, refills, counters and schedules. Viewing or changing this preview never mutates a service.

### Bulk service matrix

One table owns service rows, editable setting columns and the pinned Service column. Basic settings is initially selected and combines service pricing/validity with base-profile rates and network defaults. Every registered traffic group has a tab comparing base and daily FUP speed, flow cap and queue as separate scalar columns. Daily FUP tabs retain thresholds and profile settings; removing the last profile returns to Basic settings. Shared limits presents CDN and International compound columns for the selected Base/FUP profile. Each cell clearly labels Enabled, Total speed (Kbit/s) and Groups; selected groups share a combined cap while their individual group limits still apply. Ordered Cisco attributes has a separate tab with one editable column per profile; raw and structured controls remain synchronized. Internal FUP numbers, standalone international-rate and Address list controls are omitted while stored policy values remain intact. Basic Upload preserves compatibility-mode requirements.

The global toolbar provides Add group, Add FUP level, Save all changes, Revert all changes and a dirty-service count spanning every tab and hidden row. There is one global bulk save action. Individual Info/Quota editing retains section saves. The Service name and live Saved/Unsaved/Saving status share a baseline-aligned row; the name wraps and status takes at most half of the fixed column. Conflict Reload and errors stay below that row with their live announcement and focus behavior.

Only the active group's columns and pinned Service column are visible, with one sticky leaf-header row. All controls remain mounted: visibility changes never reduce payload coverage. Tabs support Left/Right/Home/End and explicit focus/selection states. Each tab retains filters, sorting and scroll positions. Header searches match current editable values case-insensitively; option labels and values are searchable, membership fields include checked labels only, and shared-limit search combines speed and checked labels. Service and page search remain global. Inactive-group filters/sorts are suspended. Numeric, checkbox and natural-text sorting keep blank/N/A last. Filtering hides existing rows and sorting moves them, preserving controls, drafts and header focus/caret.

Each service has identity-keyed draft, validation and conflict state. Save all changes validates every cached dirty service, all tabs, inactive controls and hidden rows, then commits atomically. Invalid hidden fields activate the affected group/profile and reveal and focus the row/control. Errors retain all drafts. Conflict Reload replaces only that service's draft; Revert all changes discards all bulk drafts. Added or removed profiles take effect after successful save. Add FUP level uses an inline form for one service or all grouped services, preflights thresholds/limits and selects the new profile. Add group creates an explicitly Pending tab and per-profile/per-service draft controls, including hidden services. Save persists pending configuration subject to the selected NAS implementation's support; Revert restores saved groups. Removing a group returns focus to the active tab.

Save preparation and cleanup share a guarded lifecycle. Detached controls are skipped before reading; preparation failure reports that no changes were sent and retains drafts. Busy flags are released before best-effort refresh/render/focus so a stale reader cannot strand Saving. API calls have a complete-response deadline (30 seconds), including JSON parsing. A timeout is unconfirmed: drafts remain, no retry is automatic, and Check saved revisions is available before retrying or replacing a draft.

### Settings

The administrator-only Billing and quota form owns global currency, quota unit and Daily reset timezone. Currency applies to service, reseller, static-IP and refill prices and new invoices. Prices retain two decimal places, including LBP; changing currency does not convert numeric amounts or alter existing invoice/payment snapshots. Grouped-service quota selects Decimal MB or Binary MiB: threshold numbers stay while bytes are recalculated, usage history remains and current FUP may change. Manual service allowance retains GiB. Save is atomic and revision-checked; conflicts or uncertain saves require reloading saved settings. Service forms omit these global controls and Address list inputs while preserving stored attributes and dirty drafts.

Daily flow grouping, quota/FUP, refills, counters and online-time windows use the named daily reset timezone. Migration inherits the shared service timezone with configured server timezone fallback; historical records remain. Existing billing calendars, monthly FUP and explicit schedules keep their calendar behavior. Daily labels/sidebar context use the reset timezone; ordinary dates and financial reporting use the application timezone. Service-level timezone controls remain omitted.

### Help, feedback and related tools

Small information controls beside headings and labels expose supplementary text on hover, keyboard focus or tap. Escape and outside interaction dismiss the popup, only one is open at a time, and it remains readable in scrolling tables/dialogs. Required labels, values, access/payment states, errors, confirmations and actions remain visible. A skip link, screen-reader labels, reduced-motion support and native dialog behavior are shared. Creation/editing uses inline panels; quota-bypass removal uses a protected confirmation dialog. Every mutation has pending, success or specific inline error feedback. Empty views describe the next setup step; demonstration records are explicitly labeled.

Services summaries/distribution use scoped saved records; projected default-price revenue is labeled an estimate and stays separate from collected income. Service reseller uses a searchable list beside service terms and readable inherited/enabled/disabled/removed states; removing future sale eligibility does not imply stopped paid access. Static-IP inventory keeps status filters, rental duration, owner reservation and unpaid invoice state visible; auto-renew means invoice creation with manual payment, and rental expiry remains distinct from prepaid expiry. Counter forms distinguish Statistics from Bypass and explain free percentages. Traffic queues are subnet statistics, without implying Linux queue editing or ping measurement. Free time says charge ratio. Bandwidth schedules expose timezone, starting weekdays, percent/fixed changes, exceptions and excluded resellers, with creation-order and cross-midnight help.

Service screens omit import-origin badges, source record IDs, source-host panels and archived billing references. Internal provenance remains available to protection and audit logic; protocol-relevant plan, group, pool and address-list names retain their meaning. Compatibility help distinguishes stored fees, proration/anchors, unsupported burst shortcuts and dynamic time quotas from effective controls. The workspace does not imply source-configuration writes or a live network cutover.

### Runtime boundaries

The dependency-free Node and vanilla-browser implementation keeps tokens and text styles in `public/styles.css`, shell/bulk matrix in `public/app.js`, Services views in `public/services-workspace.js`, shared profile drafts in `public/service-matrix.js` and active-column allocation in `public/matrix-layout.js`. Resize observers disconnect on rerender/navigation. Backend values use DOM text nodes. Runtime assets, fonts, inline SVG icons and API calls stay on the same origin; the interface needs no remote asset service. The content security policy can disallow inline script/style.

## Do's and Don'ts

### Do:

- **Do** use Clearline's pale blue navigation, white work areas and shared cobalt selection state.
- **Do** preserve the compact rail, fixed Service column, internal matrix scrolling and full touch targets.
- **Do** keep operational labels, conflicts, pending states and error recovery visible beside their controls.
- **Do** validate and save every dirty bulk draft, including services and controls hidden by filters or tabs.
- **Do** serve Manrope and its licence locally, with the existing system sans fallback.

### Don't:

- **Don't** restore the superseded charcoal rail or teal action palette.
- **Don't** turn an unconfirmed save into a success message or retry it automatically.
- **Don't** widen the document to fit matrix groups or resize the pinned Service column to consume spare width.
- **Don't** replace required labels or actions with help popups, source-origin badges or color alone.
- **Don't** invent live status, combine unlike currencies, or imply that viewing a policy changes it.
