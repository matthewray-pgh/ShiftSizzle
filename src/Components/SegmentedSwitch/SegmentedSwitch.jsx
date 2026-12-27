import { useRef } from "react";

import "./SegmentedSwitch.scss";

// Two or more mutually exclusive views on a grey track ("My shifts |
// Everyone"). Behaves as a radio group: one tab stop, arrow keys move the
// choice.
export const SegmentedSwitch = ({ options, value, onChange, label, className = "" }) => {
  const buttonsRef = useRef([]);
  const selectedIndex = Math.max(0, options.findIndex((option) => option.value === value));

  const choose = (index) => {
    const option = options[index];
    if (!option) return;
    onChange(option.value);
    buttonsRef.current[index]?.focus();
  };

  const handleKeyDown = (event) => {
    const last = options.length - 1;
    const keys = {
      ArrowRight: selectedIndex === last ? 0 : selectedIndex + 1,
      ArrowDown: selectedIndex === last ? 0 : selectedIndex + 1,
      ArrowLeft: selectedIndex === 0 ? last : selectedIndex - 1,
      ArrowUp: selectedIndex === 0 ? last : selectedIndex - 1,
      Home: 0,
      End: last,
    };
    if (event.key in keys) {
      event.preventDefault();
      choose(keys[event.key]);
    }
  };

  return (
    <div className={`ss-segmented ${className}`.trim()} role="radiogroup" aria-label={label} onKeyDown={handleKeyDown}>
      {options.map((option, index) => {
        const selected = index === selectedIndex;
        return (
          <button
            key={option.value}
            ref={(node) => { buttonsRef.current[index] = node; }}
            type="button"
            role="radio"
            aria-checked={selected}
            tabIndex={selected ? 0 : -1}
            className={`ss-segmented__option ${selected ? "is-selected" : ""}`.trim()}
            onClick={() => onChange(option.value)}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
};
