import { afterEach, describe, expect, it } from 'vitest'

import { isEditableElement } from '@/components/pdf/CanvasPositionControls'
import { isEditableTarget } from '@/lib/keyboard'

afterEach(() => {
  document.body.innerHTML = ''
})

describe('isEditableTarget', () => {
  it('returns false for null, window, document, and plain non-editable elements', () => {
    const div = document.createElement('div')
    const button = document.createElement('button')
    document.body.append(div, button)

    expect(isEditableTarget(null)).toBe(false)
    expect(isEditableTarget(window)).toBe(false)
    expect(isEditableTarget(document)).toBe(false)
    expect(isEditableTarget(div)).toBe(false)
    expect(isEditableTarget(button)).toBe(false)
  })

  it('detects input, textarea, and select elements', () => {
    const input = document.createElement('input')
    const textarea = document.createElement('textarea')
    const select = document.createElement('select')
    document.body.append(input, textarea, select)

    expect(isEditableTarget(input)).toBe(true)
    expect(isEditableTarget(textarea)).toBe(true)
    expect(isEditableTarget(select)).toBe(true)
  })

  it('detects contenteditable elements, ancestors, and text Node descendants via parentElement', () => {
    const editableTrue = document.createElement('div')
    editableTrue.setAttribute('contenteditable', 'true')
    const nestedSpan = document.createElement('span')
    const textNode = document.createTextNode('hello')
    nestedSpan.append(textNode)
    editableTrue.append(nestedSpan)

    const editableEmpty = document.createElement('div')
    editableEmpty.setAttribute('contenteditable', '')
    const emptyChild = document.createElement('p')
    editableEmpty.append(emptyChild)

    const plainDiv = document.createElement('div')
    const plainText = document.createTextNode('plain')
    plainDiv.append(plainText)

    document.body.append(editableTrue, editableEmpty, plainDiv)

    expect(isEditableTarget(editableTrue)).toBe(true)
    expect(isEditableTarget(nestedSpan)).toBe(true)
    expect(isEditableTarget(textNode)).toBe(true)
    expect(isEditableTarget(editableEmpty)).toBe(true)
    expect(isEditableTarget(emptyChild)).toBe(true)
    expect(isEditableTarget(plainText)).toBe(false)
  })

  it('blocks targets inside an open <dialog> by default and allows opting out', () => {
    const dialog = document.createElement('dialog')
    const button = document.createElement('button')
    dialog.append(button)
    document.body.append(dialog)

    // Closed dialog does not block non-editable elements
    expect(isEditableTarget(button)).toBe(false)

    // Open dialog blocks by default
    dialog.setAttribute('open', '')
    expect(isEditableTarget(button)).toBe(true)
    expect(isEditableTarget(dialog)).toBe(true)
    expect(isEditableElement(button)).toBe(true)

    // Explicit opt-out allows non-editable button inside open dialog
    expect(isEditableTarget(button, { blockOpenDialog: false })).toBe(false)
  })

  it('exempts checkbox and radio inputs only when allowCheckableInputs is true', () => {
    const checkbox = document.createElement('input')
    checkbox.type = 'checkbox'
    const radio = document.createElement('input')
    radio.type = 'radio'
    const text = document.createElement('input')
    text.type = 'text'
    document.body.append(checkbox, radio, text)

    expect(isEditableTarget(checkbox)).toBe(true)
    expect(isEditableTarget(radio)).toBe(true)
    expect(isEditableTarget(text)).toBe(true)

    expect(isEditableTarget(checkbox, { allowCheckableInputs: true })).toBe(false)
    expect(isEditableTarget(radio, { allowCheckableInputs: true })).toBe(false)
    expect(isEditableTarget(text, { allowCheckableInputs: true })).toBe(true)
  })

  it('treats plaintext-only contenteditable regions as editable', () => {
    const region = document.createElement('div')
    region.setAttribute('contenteditable', 'plaintext-only')
    const child = document.createElement('span')
    region.append(child)
    document.body.append(region)
    expect(isEditableTarget(child)).toBe(true)
  })
})
