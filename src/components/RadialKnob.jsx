import React, { useEffect, useRef } from 'react';

const formatKnobValue = (val, min, max, step) => {
    if (min === undefined || max === undefined) return `${Math.round(val * 100)}%`;
    let actual = min + (val * (max - min));
    if (step) {
        const decimals = (String(step).split('.')[1] || '').length;
        actual = Math.round(actual / step) * step;
        actual = parseFloat(actual.toFixed(decimals));
    }
    const decimals = step ? (String(step).split('.')[1] || '').length : ((max - min) <= 10 ? 2 : 0);
    const text = Number(actual).toFixed(decimals);
    return text.replace(/\.?0+$/, '') || '0';
};

const RadialKnob = ({ value, onChange, label, onDrop, size = 40, isAssigned, min, max, step, className: extraClassName, ...props }) => {
    const knobRef = useRef(null);
    const indicatorRef = useRef(null);
    const valueTextRef = useRef(null);
    const draggingValueRef = useRef(value);
    const isDraggingRef = useRef(false);

    // value 0-1
    const rotation = -135 + (value * 270);

    const updateDOM = (val) => {
        const rot = -135 + (val * 270);
        if (indicatorRef.current) {
            indicatorRef.current.style.transform = `rotate(${rot}deg)`;
        }
        if (valueTextRef.current) {
            valueTextRef.current.innerText = formatKnobValue(val, min, max, step);
        }
    };

    // Sync Ref with Prop when NOT dragging
    useEffect(() => {
        if (!isDraggingRef.current) {
            draggingValueRef.current = value;
            updateDOM(value);
        }
    }, [value, min, max, step]);

    const handleMouseDown = (e) => {
        if (!isAssigned || e.button !== 0) return;
        e.preventDefault();
        isDraggingRef.current = true;
        const startY = e.clientY;
        const startVal = draggingValueRef.current;
        
        const handleMouseMove = (ev) => {
            const delta = startY - ev.clientY;
            const change = delta / 200; // sensitivity
            const newVal = Math.max(0, Math.min(1, startVal + change));
            draggingValueRef.current = newVal;
            updateDOM(newVal);
            onChange(newVal);
        };

        const handleMouseUp = () => {
            isDraggingRef.current = false;
            window.removeEventListener('mousemove', handleMouseMove);
            window.removeEventListener('mouseup', handleMouseUp);
        };

        window.addEventListener('mousemove', handleMouseMove);
        window.addEventListener('mouseup', handleMouseUp);
    };

    const handleWheelLocal = (e) => {
        e.preventDefault();
        e.stopPropagation();
        // Normalize delta: some mice report line-based deltas (deltaMode 1),
        // most report pixels (~100 per notch). Convert to a value step that is
        // ~1% per wheel notch; trackpads produce smaller, smoother deltas.
        const delta = e.deltaMode === 1 ? e.deltaY * 3 : e.deltaY;
        const change = delta * -0.0001;
        const newVal = Math.max(0, Math.min(1, draggingValueRef.current + change));
        draggingValueRef.current = newVal;
        updateDOM(newVal);
        onChange(newVal);
    };

    useEffect(() => {
        const knobElement = knobRef.current;
        if (!knobElement) return;
        knobElement.addEventListener('wheel', handleWheelLocal, { passive: false });
        return () => knobElement.removeEventListener('wheel', handleWheelLocal);
    }, [onChange]); 

    const handleDragOver = (e) => {
        if (onDrop) {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'link';
        }
    };

    const handleDrop = (e) => {
        if (onDrop) {
            e.preventDefault();
            try {
                const rawData = e.dataTransfer.getData('application/x-truelazer-param');
                const data = JSON.parse(rawData);
                if (data && (data.type === 'range' || data.type === 'number')) {
                    onDrop(data);
                }
            } catch (err) {
                console.error('[RadialKnob] Drop Error:', err);
            }
        }
    };

    return (
        <div className={`quick-assign-knob ${!isAssigned ? 'unassigned' : ''} ${extraClassName || ''}`.trim()}
             ref={knobRef}
             style={{ userSelect: 'none' }}
             onDragOver={handleDragOver} 
             onDrop={handleDrop}
             onMouseDown={handleMouseDown}
             {...props}
        >
		<div className="knob-label" title={label}>{label}</div>
			<div className="knob-circle" >
				<div className="knob-indicator" ref={indicatorRef} style={{ transform: `rotate(${rotation}deg)` }}></div>
			</div>
        
			<div className="knob-value" ref={valueTextRef} style={{ fontSize: '9px', color: '#888', marginTop: '2px' }}>{formatKnobValue(value, min, max, step)}</div>
        </div>
    );
};

export default RadialKnob;