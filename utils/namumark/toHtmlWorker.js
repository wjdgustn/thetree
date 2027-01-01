const { highlight } = require('highlight.js');
const crypto = require('crypto');
const ivm = require('isolated-vm');
const fs = require('fs');
const { workerData } = require('piscina');

global.config = workerData.config;

const utils = require('./utils');
const mainUtils = require('../');
const globalUtils = require('../global');
const { ACLTypes } = require('../types');

const parser = require('./parser');

const link = require('./syntax/link');
const macro = require('./syntax/macro');
const table = require('./syntax/table');

const MAXIMUM_LENGTH = 1000000;

const jsGlobalRemover = fs.readFileSync('./utils/namumark/utils/jsGlobalRemover.js', 'utf8');

const parentResponsePromise = {};
const topToHtml = module.exports = async parameter => {
    if(parameter[0]?.batch) return await Promise.all(parameter[0].batch.map(a => topToHtml(a)));

    const [parsed, options = {}] = parameter;

    options.originalDocument ??= options.document;
    const {
        document,
        dbDocument,
        originalDocument,
        rev,
        thread = false,
        dbComment,
        aclData = {},
        commentId,
        includeData = null,
        config,
        port,
        isInternal,
        includeIndex = -1
    } = options;
    global.config = config;

    let isolate;
    let isolateContext;
    if(options.Store == null) {
        isolate = new ivm.Isolate({ memoryLimit: 8 });
        isolateContext = await isolate.createContext();
    }
    // Node.js 24 사용 시 using으로 변경
    try {
    const Store = options.Store ??= {
        dbDocuments: [],
        revDocCache: [],
        parsedIncludes: [],
        links: [],
        files: [],
        categories: [],
        heading: {
            list: [],
            html: ''
        },
        headingSpanIdCount: {},
        footnote: {
            index: 0,
            values: [],
            list: []
        },
        error: null,
        errorCode: null,
        voteIndex: -1,
        includeIndex: -1,
        macro: {
            counts: {}
        },
        embed: {
            text: null,
            image: null
        },
        isolate,
        isolateContext,
        darkStyles: {},
        ...(options.StorePatch ?? {})
    }

    const toHtml = (doc, newOptions) => topToHtml([doc, {
        ...options,
        ...newOptions,
        skipInit: true
    }]);

    const parentAction = async (type, data = {}) => {
        if(port.thetreeClosed) throw new Error('port closed');

        const id = crypto.randomUUID();
        port.postMessage({
            id,
            type,
            ...data
        });
        return await new Promise((resolve, reject) => {
            parentResponsePromise[id] = { resolve, reject, port };
        });
    }
    if(!port.onmessage) {
        port.onmessage = msg => {
            const id = msg.data.id;
            if(!id) return;
            const pending = parentResponsePromise[id];
            if(!pending) return;
            delete parentResponsePromise[id];
            pending.resolve(msg.data.result);
        }
        port.once('close', () => {
            port.thetreeClosed = true;
            for(let [id, pending] of Object.entries(parentResponsePromise)) {
                if(pending.port !== port) continue;
                delete parentResponsePromise[id];
                pending.reject(new Error('port closed'));
            }
        });
    }

    const isTop = !!parsed?.result;
    let doc = isTop ? parsed.result : parsed;

    if(!isTop && !Array.isArray(doc))
        doc = [doc];

    if(!isTop && !parsed) return '';

    // if(Array.isArray(doc[0])) {
    //     const lines = [];
    //     for(let line of doc) {
    //         lines.push(await toHtml(line));
    //     }
    //     return lines.join('<br>');
    // }

    if(isTop) {
        await Store.isolateContext.eval(jsGlobalRemover);
        if(includeData) {
            await Promise.all(Object.entries(includeData).map(([key, value]) => Store.isolateContext.global.set(key, value)));
            Store.isolateContext.global.set('calleeTitle', globalUtils.doc_fulltitle(originalDocument));
        }
        await Store.isolateContext.eval(`
function time() {
  return ${Math.floor(Date.now() / 1000)};
}
        `.trim());
    }

    const commentPrefix = commentId ? `tc${commentId}-` : '';

    if(parsed.data && !options.skipInit) {
        const includeParams = [];
        for(let [docName, params] of Object.entries(parsed.data.includeParams)) {
            const parsedName = mainUtils.parseDocumentName(docName);
            let doc = includeParams.find(a => a.namespace === parsedName.namespace && a.title === parsedName.title);
            if(!doc) {
                doc = {
                    ...parsedName,
                    params: []
                }
                includeParams.push(doc);
            }
            doc.params.push(...params);
        }

        const parsedDocAdder = async (result, parsedDocs = [], includeParams = []) => {
            const links = [...new Set([
                ...result.data.links,
                ...result.data.categories.map(a => '분류:' + a.document),
                ...result.data.includes
            ])];

            const paramLinks = links.filter(a => a.includes('@'));
            if(includeParams.length) {
                for(let link of paramLinks) {
                    for(let params of includeParams) {
                        const newLink = await utils.parseIncludeParams(link, null, params);
                        if(!links.includes(newLink))
                            links.push(newLink);
                    }
                }
            }
            else {
                for(let link of paramLinks) {
                    const newLink = await utils.parseIncludeParams(link);
                    if(!links.includes(newLink))
                        links.push(newLink);
                }
            }

            for(let link of links) {
                if(link.startsWith(':')) {
                    const slicedLink = link.slice(1);
                    if(config.namespaces.some(a => slicedLink.startsWith(a + ':')))
                        link = slicedLink;
                }
                if(document) {
                    const docTitle = globalUtils.doc_fulltitle(document);
                    if(link.startsWith('../')) {
                        link = link.slice(3);

                        const splittedDocument = docTitle.split('/');
                        splittedDocument.pop();
                        const document = splittedDocument.join('/');
                        link = `${document}${(document && link) ? '/' : ''}${link}`;

                        link ||= docTitle;
                    }
                    else if(link.startsWith('/'))
                        link = docTitle + link;
                }

                const item = mainUtils.parseDocumentName(link);
                if(!parsedDocs.some(a => a.namespace === item.namespace && a.title === item.title))
                    parsedDocs.push(item);

                if(result.data.includes.includes(link))
                    item.isInclude = true;
            }
            return parsedDocs;
        }
        const parsedDocFinder = async parsedDocs => {
            parsedDocs = parsedDocs
                .filter(a => !Store.dbDocuments.some(b => a.namespace === b.namespace && a.title === b.title));

            const namespaces = [...new Set(parsedDocs.map(a => a.namespace))];

            const query = { $or: [] };
            for(let namespace of namespaces) {
                query.$or.push({
                    namespace,
                    title: {
                        $in: parsedDocs.filter(a => a.namespace === namespace).map(a => a.title)
                    }
                });
            }
            if(query.$or.length) {
                const result = await parentAction('db', {
                    model: 'Document',
                    action: 'find',
                    data: query
                });
                Store.dbDocuments.push(...[
                    ...result,
                    ...parsedDocs
                        .map(a => !result.some(b => a.namespace === b.namespace && a.title === b.title) ? {
                            ...a,
                            contentExists: false
                        } : null)
                        .filter(a => a)
                ]);
            }

            if(!thread) {
                const revDocs = Store.dbDocuments
                    .filter(a => (a.namespace.includes('파일')
                            || parsedDocs.find(b => a.namespace === b.namespace && a.title === b.title)?.isInclude)
                        && !Store.revDocCache.some(b => a.namespace === b.namespace && a.title === b.title));
                const docRevs = await parentAction('db', {
                    model: 'History',
                    action: 'find',
                    data: {
                        document: {
                            $in: revDocs.map(a => a.uuid)
                        },
                        latest: true
                    },
                    sort: { rev: -1 }
                });

                const nsACLResultCache = {};
                for(let doc of revDocs) {
                    let readable;
                    if(doc.contentExists) {
                        if(doc.lastReadACL === -1) {
                            if(nsACLResultCache[doc.namespace] == null) {
                                const { result } = await parentAction('aclCheck', {
                                    getOptions: [{ namespace: doc.namespace }, doc],
                                    checkOptions: [ACLTypes.Read, aclData]
                                });
                                readable = result;
                                nsACLResultCache[doc.namespace] = readable;
                            }

                            readable = nsACLResultCache[doc.namespace];
                        }
                        else {
                            const { result } = await parentAction('aclCheck', {
                                getOptions: [{ document: doc }],
                                checkOptions: [ACLTypes.Read, aclData]
                            });
                            readable = result;
                        }
                    }
                    else readable = false;

                    Store.revDocCache.push({
                        namespace: doc.namespace,
                        title: doc.title,
                        readable,
                        rev: docRevs.find(a => a.document === doc.uuid)
                    });
                }
            }
        }

        const topDocs = await parsedDocAdder(parsed);
        await parsedDocFinder(topDocs);

        const includeDocs = [];
        for(let docName of topDocs.filter(a => a.isInclude)) {
            const doc = Store.revDocCache.find(a => a.namespace === docName.namespace && a.title === docName.title);
            if(!doc) continue;
            if(doc && doc.rev?.content != null) {
                const params = includeParams
                    .find(a => a.namespace === docName.namespace && a.title === docName.title)?.params ?? [];
                doc.parseResult = parser(doc.rev.content);
                await parsedDocAdder(doc.parseResult, includeDocs, params);
            }
        }
        await parsedDocFinder(includeDocs);

        Store.categories = parsed.data.categories;
        for(let obj of Store.categories) {
            const cache = Store.dbDocuments.find(cache => cache.namespace === '분류' && cache.title === obj.document);
            obj.notExist = !cache?.contentExists;
        }
    }

    if(isTop) {
        const tocTitle = await parentAction('t', { key: 'namumark.toc_title' });
        const openHtml = (hide = false) => `<div class="wiki-macro-toc"><details${hide ? '' : ' open'}><summary>${tocTitle}</summary>`;
        let html = '';
        let indentLevel = 0;
        for(let heading of parsed.data.headings) {
            const prevIndentLevel = indentLevel;
            indentLevel = heading.actualLevel;

            const indentDiff = Math.abs(indentLevel - prevIndentLevel);

            if(indentLevel !== prevIndentLevel)
                for(let i = 0; i < indentDiff; i++)
                    html += indentLevel > prevIndentLevel ? '<div class="toc-indent">' : '</div>';

            html += `<span class="toc-item"><a href="#${commentPrefix}s-${heading.numText}">${heading.numText}</a>. ${await toHtml(heading.linkText)}</span>`;

            Store.heading.list.push({
                level: heading.level,
                num: heading.numText,
                title: utils.unescapeHtml(await toHtml(heading.pureText)),
                anchor: `s-${heading.numText}`
            });
        }
        for(let i = 0; i < indentLevel + 1; i++)
            html += (i === indentLevel ? '</details>' : '') + '</div>';

        Store.heading.getHtml = (hide = false) => openHtml(hide) + html;
    }

    const classGenerator = (className, noJoin = false) => {
        const arr = className.split(' ').filter(a => a).map(str => '_' + crypto.createHash('sha256').update(JSON.stringify({
            includeIndex,
            commentId,
            str
        })).digest('hex').slice(0, 16));

        if(noJoin) return arr;
        return arr.join(' ');
    }

    const addDarkStyle = css => {
        const className = '_' + crypto.createHash('sha256').update(JSON.stringify({
            css
        })).digest('hex').slice(0, 32);
        Store.darkStyles[className] = css;
        return className;
    }

    let result = '';
    for(let obj of doc) {
        if(Store.error) break;

        if(Array.isArray(obj)) {
            const lines = [];
            for(let line of obj) {
                lines.push(await toHtml(line));
            }
            result += lines.join('');
            continue;
        }

        switch(obj.type) {
            case 'paragraph': {
                result += `<div class="wiki-paragraph">${await toHtml(obj.lines)}</div>`;
                break;
            }

            case 'heading': {
                const text = await toHtml(obj.text);

                let headingSpanId = utils.escapeHtml(utils.parsedToText(obj.text));
                const spanIdCounts = Store.headingSpanIdCount;
                const spanIdCount = spanIdCounts[headingSpanId] = (spanIdCounts[headingSpanId] ?? 0) + 1;
                if(spanIdCount > 1) headingSpanId += `_${spanIdCount}`;

                result += `<h${obj.level} class="wiki-heading${obj.closed ? ' wiki-heading-folded' : ''}">`;
                result += `<a id="s-${obj.numText}" href="#${commentPrefix}toc">${obj.numText}.</a>`;
                result += ` <span id="${headingSpanId}">${text}`;
                if(!thread) result += `
<span class="wiki-edit-section">
<a href="${utils.escapeHtml(globalUtils.doc_action_link(document, 'edit', {
                    section: obj.sectionNum
                }))}" rel="nofollow">[${await parentAction('t', { key: 'namumark.heading_edit' })}]</a>
</span>`.trim();
                result += `</span></h${obj.level}>`;
                result += `<div class="wiki-heading-content${obj.closed ? ' wiki-heading-content-folded' : ''}">`;
                result += await toHtml(obj.content);
                result += `</div>`;
                break;
            }
            case 'table':
                result += await table(obj, {
                    toHtml,
                    classGenerator,
                    Store
                });
                break;
            case 'indent':
                result += `<div class="wiki-indent">${await toHtml(obj.content)}</div>`;
                break;
            case 'blockquote':
                result += `<blockquote class="wiki-quote">${await toHtml(obj.content)}</blockquote>`;
                break;
            case 'hr':
                result += '<hr>';
                break;
            case 'list': {
                const tagName = obj.listType === '*' ? 'ul' : 'ol';
                const listClass = {
                    '*': '',
                    '1': '',
                    'a': 'wiki-list-alpha',
                    'A': 'wiki-list-upper-alpha',
                    'i': 'wiki-list-roman',
                    'I': 'wiki-list-upper-roman'
                }[obj.listType];
                result += `<${tagName} class="wiki-list${listClass ? ` ${listClass}` : ''}"${tagName === 'ol' ? ` start="${obj.startNum}"` : ''}>`;
                for(let item of obj.items) {
                    result += `<li>${await toHtml(item)}</li>`;
                }
                result += `</${tagName}>`;
                break;
            }

            case 'wikiSyntax':
                let wikiParamsStr = await utils.parseIncludeParams(obj.wikiParamsStr, Store.isolateContext);

                const wikiParamsMatch = name => wikiParamsStr.match(new RegExp(`(?<=(^| )${name}=")(.*?)(?=")`))?.[0] || '';
                let style = wikiParamsMatch('style');
                let darkStyle = wikiParamsMatch('dark-style');
                let className = wikiParamsMatch('class');
                const lang = wikiParamsMatch('lang');
                let tag = wikiParamsMatch('tag');
                let onclick = wikiParamsMatch('onclick');

                className = classGenerator(className);

                style = utils.cssFilter(style);
                darkStyle = utils.cssFilter(darkStyle, { allImportant: true });

                if(!['div', 'a', 'span'].includes(tag)) tag = 'div';

                if(onclick) {
                    const onClickList = onclick.split(';');
                    const validOnclickList = [];
                    for(let onclickStr of onClickList) {
                        const onclickParams = onclickStr.split(',').filter(a => a);
                        switch(onclickParams[0]) {
                            case 'add-class':
                            case 'remove-class':
                            case 'toggle-class': {
                                if(onclickParams.length !== 3) {
                                    onclickStr = '';
                                    break;
                                }
                                onclickParams[1] = classGenerator(onclickParams[1]);
                                onclickParams[2] = classGenerator(onclickParams[2]);
                                onclickStr = onclickParams.join(',');
                                break;
                            }
                            default:
                                onclickStr = '';
                        }
                        if(onclickStr) validOnclickList.push(onclickStr);
                    }
                    onclick = validOnclickList.join(';');
                }

                if(darkStyle) className += ` ${addDarkStyle(darkStyle)}`;

                result += `<${tag}${className ? ` class="${className.trim()}"` : ''}${lang ? ` lang="${utils.escapeHtml(lang)}"` : ''}${onclick ? ` data-onclick="${utils.escapeHtml(onclick)}"` : ''}${style ? ` style="${utils.escapeHtml(style)}"` : ''}${(tag === 'a' && onclick) ? ' href="#"' : ''}>${await toHtml(obj.content)}</${tag}>`;
                break;
            case 'syntaxSyntax':
                result += `<pre><code>${highlight(obj.content, { language: obj.lang }).value}</code></pre>`;
                break;
            case 'htmlSyntax':
                result += utils.sanitizeHtml(await utils.parseIncludeParams(obj.text, Store.isolateContext));
                break;
            case 'folding':
                result += `<details class="wiki-folding"><summary>${utils.escapeHtml(obj.text)}</summary><div>${await toHtml(obj.content)}</div></details>`;
                break;
            case 'ifSyntax':
                const evalResult = await utils.runJavascript(Store.isolateContext, obj.expression);
                if(evalResult) result += await toHtml(obj.content);
                break;
            case 'styleSyntax':
                result += `<style>${
                    utils.escapeCss(
                        utils.fullCssFilter(await utils.parseIncludeParams(obj.content, Store.isolateContext), { classGenerator })
                    )
                }</style>`;
                break;
            case 'latex':
                result += utils.katex(obj.content, true);
                break;

            case 'text':
                result += utils.escapeHtml(await utils.parseIncludeParams(obj.text, Store.isolateContext)).replaceAll('\n', '<br>');
                break;
            case 'bold':
                result += `<strong>${await toHtml(obj.content)}</strong>`;
                break;
            case 'italic':
                result += `<em>${await toHtml(obj.content)}</em>`;
                break;
            case 'strike':
                result += `<del>${await toHtml(obj.content)}</del>`;
                break;
            case 'underline':
                result += `<u>${await toHtml(obj.content)}</u>`;
                break;
            case 'sup':
                result += `<sup>${await toHtml(obj.content)}</sup>`;
                break;
            case 'sub':
                result += `<sub>${await toHtml(obj.content)}</sub>`;
                break;
            case 'legacyMath':
                result += utils.katex(obj.content);
                break;
            case 'commentNumber':
                result += `<a href="#${obj.num}" class="wiki-self-link">#${obj.num}</a>`;
                break;
            case 'commentMention': {
                let notExist = false;
                const document = mainUtils.parseDocumentName(obj.link);
                const cache = Store.dbDocuments.find(cache => cache.namespace === document.namespace && cache.title === document.title);
                if(cache) notExist = !cache.contentExists;
                else notExist = true;

                const classList = ['wiki-link-internal'];
                if(notExist) classList.push('not-exist');

                const rel = [];
                if(notExist) rel.push('nofollow');

                result += `<a href="${utils.escapeHtml(globalUtils.doc_action_link({ namespace: '사용자', title: obj.name }, 'w'))}" title="사용자:${utils.escapeHtml(obj.name)}" class="${classList.join(' ')}" rel="${rel.join(' ')}">@${utils.escapeHtml(obj.name)}</a>`;
                break;
            }
            case 'scaleText':
                result += `<span class="wiki-size-${obj.isSizeUp ? 'up' : 'down'}-${obj.size}">${await toHtml(obj.content)}</span>`;
                break;
            case 'colorText':
                result += `<span${obj.color ? ` style="color:light-dark(${obj.color},${obj.darkColor || obj.color})"` : ''}>${await toHtml(obj.content)}</span>`;
                break;
            case 'literal': {
                const hasNewline = obj.text.includes('\n');
                const text = utils.escapeHtml(obj.text).replaceAll('\n', '<br>');
                if(hasNewline) result += '<pre>';
                result += `<code>${text}</code>`;
                if(hasNewline) result += '</pre>';
                break;
            }
            case 'link':
                result += await link(obj, {
                    document: originalDocument,
                    dbDocument,
                    rev,
                    thread,
                    toHtml,
                    Store,
                    includeData,
                    isInternal
                });
                break;
            case 'macro':
                obj.params = await utils.parseIncludeParams(obj.params, Store.isolateContext);
                result += await macro(obj, {
                    thread,
                    dbComment,
                    includeData,
                    commentPrefix,
                    commentId,
                    toHtml,
                    aclData,
                    Store,
                    heading: Store.heading,
                    revDocCache: Store.revDocCache,
                    parsedIncludes: Store.parsedIncludes,
                    parentAction
                });
                break;
            case 'footnote': {
                const index = ++Store.footnote.index;
                const name = obj.name || index.toString();
                // const value = await toHtml(obj.value);

                const prevFootnote = Store.footnote.values.find(a => a.name === name);
                let html = prevFootnote?.html;
                let text = prevFootnote?.text;
                if(prevFootnote == null) {
                    const valueObj = {
                        name,
                        content: obj.value
                    }
                    Store.footnote.values.push(valueObj);

                    html = valueObj.html = await toHtml(obj.value);
                    text = valueObj.text = utils.parsedToText(obj.value);
                }

                Store.footnote.list.push({
                    name,
                    index
                });

                result += `<a class="wiki-fn-content" title="${utils.escapeHtml(text)}" href="#${commentPrefix}fn-${utils.escapeHtml(name)}"><span id="${commentPrefix}rfn-${index}"></span>[${utils.escapeHtml(name)}]</a>`;
                break;
            }

            default:
                console.trace();
                console.error('missing implementation:', obj.type);
        }

        if(result.length > (config.document_maximum_length ?? MAXIMUM_LENGTH)) {
            Store.error = await parentAction('t', { key: 'namumark.errors.maximum_length_html' });
            Store.errorCode = 'too_large_document';
            break;
        }
    }

    if(isTop && !includeData && Object.keys(Store.darkStyles).length) {
        let darkStyleHtml = '<style>';
        for(let [className, css] of Object.entries(Store.darkStyles)) {
            darkStyleHtml += utils.escapeCss(`.theseed-dark-mode .${className}{${css}}`);
        }
        darkStyleHtml += '</style>';
        result += darkStyleHtml;

        if(result.length > (config.document_maximum_length ?? MAXIMUM_LENGTH)) {
            Store.error = await parentAction('t', { key: 'namumark.errors.maximum_length_html' });
            Store.errorCode = 'too_large_document';
        }
    }

    if(Store.error)
        result = Store.error;

    if(isTop) {
        if(!includeData) {
            const hasHeading = parsed.result.some(a => a.type === 'heading');
            const target = hasHeading ? parsed.result.filter(a => a.type === 'heading').map((a, i) => {
                const result = [];
                if(i) result.push(a.text);
                result.push(a.content);
                return result;
            }) : parsed.result;
            const embedText = utils.parsedToText(target, true);
            Store.embed.text = embedText
                .replaceAll('\n', ' ')
                .replaceAll('  ', ' ')
                .trim()
                .slice(0, 200);
        }

        return {
            html: Store.error ? `<h2>${result}</h2>` : result,
            errorMsg: result,
            errorCode: Store.errorCode,
            links: Store.links,
            files: Store.files,
            categories: Store.categories,
            headings: Store.heading.list,
            hasError: !!Store.error,
            embed: Store.embed
        }
    }
    return result;
    } finally {
        isolate?.dispose();
    }
}