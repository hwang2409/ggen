/** "19:47" in the viewer's own time zone: version lists, review, and every other wall-clock label share it. */
export const clock = (iso: string) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
