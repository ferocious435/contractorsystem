import {renderWritingSources} from './business-writing-result';
import type {LetterSourceRef} from './letter-draft-types';

/** The file contains the current editor text; no short-lived Blob URL is needed. */
export function letterTextDownload(subject:string,text:string,proposalSources:readonly LetterSourceRef[]=[]):{href:string;filename:string}{
    let name=(subject.trim().toWellFormed()||'מכתב עבודה').replace(/[\\/:*?"<>|\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu,'_');
    name=Array.from(name).slice(0,120).join('').replace(/[. ]+$/u,'')||'מכתב עבודה';
    if(/^(?:con|prn|aux|nul|com\d|lpt\d)$/iu.test(name))name='מכתב_'+name;
    const contents = proposalSources.length ? text + '\n\nמקורות שמורים:\n' + renderWritingSources(
        proposalSources.map((source, index) => ({...source, sourceId:'S' + (index + 1)}))) : text;
    return {href:'data:text/plain;charset=utf-8,'+encodeURIComponent('\ufeff'+contents.toWellFormed()),filename:name+'.txt'};
}
