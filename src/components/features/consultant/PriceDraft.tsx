"use client";

import { useId, useState } from 'react';
import { letterTextDownload } from '@/utils/correspondence-download';

export function PriceDraft({ draft }: { draft: string }) {
    const id = useId();
    const [text, setText] = useState(draft);
    const file = letterTextDownload('ניתוח מחיר', text);
    return <section className="ti-stack">
        <div className="ti-field">
            <label className="ti-field__label" htmlFor={id}>טיוטת ניתוח מחיר</label>
            <textarea id={id} className="ti-textarea" dir="auto" rows={10} value={text}
                onChange={event => setText(event.target.value)}/>
        </div>
        <div className="ti-actions">
            {text.trim() && <a className="ti-button ti-button--secondary" href={file.href} download={file.filename}>הורדת התחשיב</a>}
        </div>
    </section>;
}
