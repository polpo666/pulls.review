import type { MarkdownProps } from '@comark/vue'
import { defineComponent } from 'vue'

const ImageText = defineComponent({
  inheritAttrs: false,
  props: { alt: String },
  setup: props => () => props.alt || null,
})

/**
 * Preserve Markdown formatting while preventing model-generated media from
 * loading automatically when the team opens the result.
 */
export const analysisMarkdownProps = import.meta.env.PR_TEAM
  ? {
    options: { registerDefaultPlugins: false },
    components: { img: ImageText },
  } satisfies Partial<MarkdownProps>
  : undefined
