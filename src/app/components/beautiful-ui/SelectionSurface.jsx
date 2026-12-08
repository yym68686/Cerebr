import { BeautifulSurface } from './BeautifulSurface.jsx';

const styles = `.cerebr-selection-theme { pointer-events: none; width: max-content; } [data-selection-pill], .selection-customizer, .selection-error { pointer-events: auto; cursor: default; } input, textarea { cursor: text; } button :is(svg, span), button svg * { pointer-events: none; cursor: inherit; }`;

export function SelectionSurface({ hostRef, children }) {
    return <BeautifulSurface hostRef={hostRef} className="cerebr-selection-theme" styles={styles}>{children}</BeautifulSurface>;
}
