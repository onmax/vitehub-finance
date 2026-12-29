import { onScopeDispose, ref, watch } from "vue"

// More rows than a tall screen shows, few enough to draw without a long pause on a slow phone.
const SCREENFUL = 25

/**
 * How many rows of a long list to draw now: from the top, until a screenful of them isn't on the page yet, then `more`
 * new ones after each paint until all are there. Rows already drawn stay, so a refresh takes none away, and once the
 * list is full find-in-page, the keyboard, and screen readers reach every row.
 */
export function useDrawnRows(ids: () => string[], more = 100) {
  const count = ref(0)
  let drawn = new Set<string>()
  let frame = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const stop = () => {
    cancelAnimationFrame(frame)
    clearTimeout(timer)
  }
  function draw(list: string[], most = SCREENFUL) {
    stop()
    let added = 0
    const end = list.findIndex((id) => !drawn.has(id) && ++added > most)
    count.value = end < 0 ? list.length : end
    drawn = new Set(list.slice(0, count.value))
    // The timeout runs once the frame has painted.
    if (end >= 0) frame = requestAnimationFrame(() => (timer = setTimeout(() => draw(list, more))))
  }
  watch(ids, (list) => draw(list), { immediate: true })
  onScopeDispose(stop)
  return count
}
