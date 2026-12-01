import type {LetterSourceRef} from '@/utils/letter-draft-types';
import {validReadingHash} from '@/utils/visual-source-reading';

export function EvidenceSourceLinks({projectId,source}:{projectId:string;source:LetterSourceRef}){
    if(!source.documentId)return null;
    const project={projectId,documentId:source.documentId};
    const file=new URLSearchParams(project);
    const fragment=source.fragment;
    if(fragment)file.set('sourceHash',fragment.sourceHash);
    const fragmentQuery=fragment&&source.textHash?new URLSearchParams({...project,sourceHash:fragment.sourceHash,
        textHash:source.textHash,unitId:fragment.unitId,targetId:fragment.targetId,proofHash:fragment.proofHash}):null;
    const part=source.msgPart,attachment=part&&validReadingHash(part.sourceHash)&&validReadingHash(part.partId)
        ?new URLSearchParams({...project,sourceHash:part.sourceHash,partId:part.partId}):null;
    return <div className="ti-actions">
        <a className="ti-button ti-button--secondary" target="_blank" rel="noreferrer"
            href={'/api/documents/file?'+file+(source.pageLabel?'#page='+encodeURIComponent(source.pageLabel):'')}>פתיחת המקור המלא</a>
        {fragmentQuery&&<a className="ti-button ti-button--secondary" target="_blank" rel="noreferrer"
            href={'/api/documents/reading/fragment?'+fragmentQuery}>פתיחת האזור המאומת</a>}
        {attachment&&<a className="ti-button ti-button--secondary" target="_blank" rel="noreferrer"
            href={'/api/documents/attachment?'+attachment}>פתיחת הקובץ המצורף</a>}
    </div>;
}
