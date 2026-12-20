import { describe, it, expect } from 'vitest'
import * as React from 'react'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { defaultNearbyText } from '@storehub/schemas'
import { NearbyLockScreen } from '@/components/landing/NearbyLockScreen'
import { demoCardProps } from '@/lib/landing-demo'

// Vitest here has no automatic JSX runtime: the components under test use the classic one.
;(globalThis as { React?: unknown }).React = React

describe('landing "Cerca de tu local"', () => {
  it('shows the text of the shared function for the sample card, and no forbidden words', () => {
    const sample = demoCardProps(null, 3)
    const text = defaultNearbyText({ cardType: 'stamps', points: 3, rewardThreshold: sample.rewardThreshold })
    expect(text).toBeTruthy()
    const html = renderToStaticMarkup(createElement(NearbyLockScreen, { text, sample }))
    expect(html).toContain(`>${text}<`)
    expect(html).not.toMatch(/notificaci|rastre/i)
  })
})
