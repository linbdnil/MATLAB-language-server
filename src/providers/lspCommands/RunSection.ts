import path from 'path'
import { Range } from 'vscode-languageserver'
import { TextDocument } from 'vscode-languageserver-textdocument'
import { getFilePathFromUri } from '../../utils/FileNameUtils'

/** Editor section ranges use inclusive line numbers, including nested sections. */
export function sectionAtLine (text: string, ranges: readonly Range[], line: number): Range | undefined {
    const lines = text.split(/\r\n|\r|\n/)
    let section: Range | undefined
    for (const range of ranges) {
        const start = range.start.line
        const end = range.end.line
        if (start < 0 || end >= lines.length || line < start || line > end) continue
        if (section === undefined || start > section.start.line ||
            (start === section.start.line && end < section.end.line)) section = range
    }
    if (section === undefined) return
    let comment = false
    for (let i = 0; i <= section.end.line; i++) {
        const content = lines[i].trim()
        if (content === '%{') comment = true
        else if (content === '%}') comment = false
        else if (!comment && i >= section.start.line && content !== '' && !content.startsWith('%')) return section
    }
}

/** Keep the native editor argument shapes used by the VS Code extension. */
export function sectionArguments (document: TextDocument, range: Range, ranges: readonly Range[], release: string | null): unknown[] | undefined {
    const match = release?.match(/^R(\d{4})([ab])$/)
    if (match === undefined || match === null) return
    const year = Number(match[1])
    if (year < 2021 || (year === 2021 && match[2] === 'a')) return

    const fileName = path.basename(getFilePathFromUri(document.uri))
    const text = document.getText()
    const common = [-1, 'vscode', '', false, false]
    if (year < 2023 || (year === 2023 && match[2] === 'a')) {
        const lines = text.split(/\r\n|\r|\n/)
        const position = lines.slice(0, range.start.line).join('\n').length + 1
        const length = lines.slice(range.start.line, range.end.line + 1).join('\n').length + 1
        return [fileName, fileName, text, position, length, ...common]
    }
    return [fileName, fileName, text, range.start.line + 1, range.end.line + 1, ...common,
        ranges.map(section => [section.start.line + 1, section.end.line + 1])]
}
