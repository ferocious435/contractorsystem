import { NextResponse } from 'next/server';
import { apiError, requireOwnedDocument, requireUser } from '@/app/api/_utils/auth';
import { record, validUuid } from '@/server/ai/contracts';
import { OWNER_CONFIRMED_LENGTH, parseOwnerConfirmedLength } from '@/utils/document-owner-confirmed-length';
import { createClient } from '@/utils/supabase/server';

export async function POST(request: Request) {
    if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
        return apiError('Expected a JSON owner confirmation', 400);
    }
    const body: unknown = await request.json().catch(() => null);
    if (!record(body) || !validUuid(body.projectId) || !validUuid(body.documentId)
        || Object.keys(body).some(key => !['projectId', 'documentId', 'sourceHash', 'page', 'metres', 'printedLabel', 'location'].includes(key))) {
        return apiError('Invalid owner confirmation', 400);
    }
    const confirmation = parseOwnerConfirmedLength(body);
    if (!confirmation) return apiError('Invalid owner confirmation', 400);

    try {
        const client = await createClient();
        const auth = await requireUser(client);
        if (!auth.ok) return auth.response;
        const { data: project, error: projectError } = await client.from('projects').select('id')
            .eq('id', body.projectId).eq('contractor_id', auth.user.id).maybeSingle();
        if (projectError) return apiError('Unable to verify project owner', 500);
        if (!project) return apiError('Only the project owner can confirm this measurement', 403);
        const owned = await requireOwnedDocument(client, body.documentId, 'id,project_id,content_hash,parsed_json,xmin');
        if (!owned.ok) return owned.response;
        const doc = owned.document;
        if (doc.project_id !== body.projectId) return apiError('Document does not belong to this project', 403);
        if (doc.content_hash !== confirmation.sourceHash) return apiError('Original document version changed', 409);
        const parsed = record(doc.parsed_json) ? doc.parsed_json : {};
        const reading = parsed.source_reading;
        if (!record(reading) || reading.format !== 'PDF' || reading.sourceHash !== confirmation.sourceHash
            || !Array.isArray(reading.expectedUnits) || !reading.expectedUnits.some(unit => record(unit)
                && Array.isArray(unit.locations) && unit.locations.some(location => record(location) && location.page === confirmation.page))) {
            return apiError('Page does not belong to the saved original PDF', 400);
        }
        if (parsed[OWNER_CONFIRMED_LENGTH] !== undefined) {
            const saved = parseOwnerConfirmedLength(parsed[OWNER_CONFIRMED_LENGTH]);
            if (!saved || JSON.stringify(saved) !== JSON.stringify(confirmation)) {
                return apiError('This document already has a different owner confirmation', 409);
            }
            return NextResponse.json({ success: true, confirmation: saved });
        }
        if (!/^\d+$/u.test(String(doc.xmin ?? ''))) return apiError('Unable to verify document revision', 409);
        const { error, count } = await client.from('documents').update({
            parsed_json: { ...parsed, [OWNER_CONFIRMED_LENGTH]: {
                ...confirmation, confirmedBy: owned.user.id, confirmedAt: new Date().toISOString(),
            } },
        }, { count: 'exact' }).eq('id', body.documentId).eq('project_id', body.projectId)
            .eq('content_hash', confirmation.sourceHash).eq('xmin', doc.xmin);
        if (error) return apiError('Unable to save owner confirmation', 500);
        if (count !== 1) return apiError('Document changed while saving owner confirmation', 409);
        return NextResponse.json({ success: true, confirmation });
    } catch {
        return apiError('Unable to save owner confirmation', 500);
    }
}
