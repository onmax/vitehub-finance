import { cloneVNode, defineComponent, h, ref } from "vue"
import { UTooltip } from "#components"

/**
 * A tooltip for something repeated down a long list, built when the pointer first reaches it: hundreds of them take
 * longer to draw than the rows they sit in. It wraps one element that can't take focus and already has `text` as its label.
 */
export default defineComponent({
  props: { text: { type: String, required: true } },
  setup(props, { slots }) {
    const reached = ref(false)
    // Touch shows no tooltips, and swapping the element under a finger would lose the tap.
    const reach = (event: PointerEvent) => {
      if (event.pointerType !== "touch") reached.value = true
    }
    return () => (reached.value ? h(UTooltip, { text: props.text }, slots) : cloneVNode(slots.default!()[0]!, { onPointerenter: reach }))
  },
})
