import React, { type ComponentProps, type KeyboardEvent, useEffect, useId, useRef, useState } from 'react';
import { useI18n } from '../contexts/I18nContext';

interface ChipInputProps {
  value: string[];
  onChange: (values: string[]) => void;
  placeholder?: string;
  label: string;
  name: string;
  disabled?: boolean;
  suggestions?: string[];
  suggestOnFocus?: boolean;
  singleValue?: { emptyLabel: string; removeLabel: string; errorId?: string };
}

interface SuggestionInputProps extends Omit<ComponentProps<'input'>, 'onChange' | 'value'> {
  value: string;
  onChange: (value: string) => void;
  suggestions?: string[];
  suggestOnFocus?: boolean;
  onChoose: (suggestion: string) => void;
  label: string;
  emptyMessage?: string;
}

/** A controlled text input with an optional listbox, shared by chips and form role fields. */
export function SuggestionInput({
  value, onChange, suggestions, suggestOnFocus, onChoose, label, emptyMessage, disabled, onKeyDown, onFocus, ...inputProps
}: SuggestionInputProps) {
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [hasTyped, setHasTyped] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const activeOptionRef = useRef<HTMLLIElement>(null);
  const listId = `${useId()}-options`;
  const query = suggestOnFocus && !hasTyped ? '' : value.trim().toLowerCase();
  const matches = suggestions && (query || suggestOnFocus)
    ? suggestions.filter((item) => item.toLowerCase().includes(query))
    : [];
  const expanded = !disabled && showSuggestions && matches.length > 0;
  const showEmpty = !disabled && showSuggestions && !!query && matches.length === 0 && !!emptyMessage;
  const activeSuggestion = expanded ? matches[activeIndex] : undefined;

  useEffect(() => {
    activeOptionRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [activeSuggestion]);

  const closeSuggestions = () => {
    setShowSuggestions(false);
    setHasTyped(false);
    setActiveIndex(-1);
  };

  const choose = (item: string) => {
    onChoose(item);
    closeSuggestions();
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (disabled || e.nativeEvent.isComposing) return;
    if (matches.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
      e.preventDefault();
      setShowSuggestions(true);
      if (e.key === 'ArrowDown') {
        setActiveIndex((activeIndex + 1) % matches.length);
      } else {
        setActiveIndex(activeIndex <= 0 ? matches.length - 1 : activeIndex - 1);
      }
    } else if ((expanded || showEmpty) && e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeSuggestions();
    } else if (e.key === 'Enter' && activeSuggestion) {
      e.preventDefault();
      choose(activeSuggestion);
    } else {
      onKeyDown?.(e);
      if (e.defaultPrevented) closeSuggestions();
    }
  };

  return (
    <>
      <input
        {...inputProps}
        type="text"
        role={suggestions ? 'combobox' : undefined}
        aria-autocomplete={suggestions ? 'list' : undefined}
        aria-expanded={suggestions ? expanded : undefined}
        aria-controls={expanded ? listId : undefined}
        aria-activedescendant={activeSuggestion ? `${listId}-${activeIndex}` : undefined}
        onFocus={(event) => {
          setShowSuggestions(true);
          onFocus?.(event);
        }}
        onClick={suggestOnFocus ? () => setShowSuggestions(true) : undefined}
        onBlur={closeSuggestions}
        value={value}
        onChange={(event) => {
          setHasTyped(true);
          setActiveIndex(-1);
          setShowSuggestions(true);
          onChange(event.target.value);
        }}
        onKeyDown={handleKeyDown}
        disabled={disabled}
      />
      {showEmpty && (
        <p role="status" className="absolute left-0 top-full z-10 mt-1 w-full rounded-control border border-line bg-surface px-3 py-2 text-sm text-ink-3 shadow-lg">
          {emptyMessage}
        </p>
      )}
      {expanded && (
        <ul
          id={listId}
          role="listbox"
          aria-label={label}
          className="absolute left-0 top-full z-10 mt-1 max-h-48 w-full overflow-y-auto overscroll-contain rounded-control border border-line bg-surface py-1 shadow-lg"
        >
          {matches.map((item, index) => (
            <li
              key={item}
              id={`${listId}-${index}`}
              ref={index === activeIndex ? activeOptionRef : undefined}
              role="option"
              aria-selected={index === activeIndex}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => choose(item)}
              className={`cursor-pointer px-3 py-1.5 text-sm font-normal text-ink hover:bg-hover ${index === activeIndex ? 'bg-surface-2' : ''}`}
            >
              {item}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

const ChipInput: React.FC<ChipInputProps> = ({ value, onChange, placeholder, label, name, disabled, suggestions, suggestOnFocus, singleValue }) => {
  const { t } = useI18n();
  const [inputValue, setInputValue] = useState('');
  const inputId = `chip-input-${name}`;
  const sameChip = (left: string, right: string) => suggestions
    ? left.trim().toLowerCase() === right.trim().toLowerCase()
    : left === right;
  const isSelected = (item: string) => value.some((chip) => sameChip(chip, item));

  const addValue = (text: string) => {
    const typed = text.trim();
    const chip = suggestions?.find((item) => sameChip(item, typed))?.trim() ?? typed;
    if (chip && !isSelected(chip)) onChange(singleValue ? [chip] : [...value, chip]);
    setInputValue('');
  };

  const removeChip = (index: number) => {
    if (disabled) return;
    onChange(value.filter((_, i) => i !== index));
  };

  return (
    <div className="w-full min-w-0">
      <label htmlFor={inputId} className="sr-only">
        {label || name}
      </label>
      <div className={`relative flex items-center property-field py-0.5 focus-within:bg-surface ${disabled ? 'cursor-not-allowed opacity-60' : ''}`}>
        <div className="flex w-full flex-wrap items-center gap-1">
          {singleValue && value.length === 0 && (
            <span className="text-xs font-normal text-ink-3">{singleValue.emptyLabel}</span>
          )}
          {value.map((item, index) => (
            <span
              key={index}
              className="inline-flex min-w-0 max-w-full shrink-0 items-center gap-0.5 rounded-chip bg-surface-2 py-0.5 pr-0.5 pl-1.5 text-xs font-medium text-ink-2"
            >
              <span className={singleValue ? 'min-w-0 whitespace-pre-wrap wrap-anywhere' : 'truncate'}>{item}</span>
              {!disabled && (
                <button
                  type="button"
                  onClick={() => removeChip(index)}
                  className="shrink-0 rounded-[3px] p-0.5 text-ink-3 transition-colors duration-200 hover:bg-hover hover:text-ink focus-ring"
                  aria-label={singleValue?.removeLabel ?? t('common.removeItem', { item })}
                >
                  <svg className="size-3" viewBox="0 0 16 16" aria-hidden="true">
                    <path d="m4.5 4.5 7 7M11.5 4.5l-7 7" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                  </svg>
                </button>
              )}
            </span>
          ))}
          <SuggestionInput
            id={inputId}
            label={label || name}
            suggestions={suggestions?.filter((item) => !isSelected(item))}
            suggestOnFocus={suggestOnFocus}
            aria-invalid={singleValue?.errorId ? true : undefined}
            aria-describedby={singleValue?.errorId}
            value={inputValue}
            data-pending-entry
            onChange={(text) => {
              if (!singleValue && text.endsWith(',')) addValue(text.slice(0, -1));
              else setInputValue(text);
            }}
            onChoose={addValue}
            onKeyDown={(event) => {
              if ((event.key === 'Enter' || (!singleValue && event.key === ',')) && (singleValue || inputValue.trim())) {
                event.preventDefault();
                addValue(inputValue);
              } else if (!singleValue && event.key === 'Backspace' && !inputValue && value.length > 0) {
                onChange(value.slice(0, -1));
              }
            }}
            placeholder={singleValue ? (disabled ? undefined : placeholder) : value.length === 0 ? placeholder : ''}
            className={`${singleValue ? 'min-w-0 basis-28 grow' : 'min-w-[2ch] flex-1'} bg-transparent text-sm font-normal text-ink outline-none placeholder:font-mono placeholder:text-xs placeholder:text-ink-3`}
            disabled={disabled}
          />
        </div>
      </div>
    </div>
  );
};

export default ChipInput;
