"use client";
// beui.dev/components/motion/input

import {
  AnimatePresence,
  animate,
  motion,
  useReducedMotion,
} from "motion/react";
import {
  forwardRef,
  useEffect,
  useId,
  useRef,
  useState,
  type InputHTMLAttributes,
  type ReactNode,
} from "react";
import { EASE_OUT } from "@/lib/ease";
import { cn } from "@/lib/utils";

export type InputClassNames = {
  /** Classes for the outer wrapper. */
  root?: string;
  /** Classes for the label above the field. */
  label?: string;
  /** Classes for the bordered box around the input and icons. */
  field?: string;
  /** Classes for the input element. */
  input?: string;
  /** Classes for the wrapper of the icon before the text. */
  leftIcon?: string;
  /** Classes for the wrapper of the icon after the text. */
  rightIcon?: string;
  /** Classes for the check mark shown while `success` is set. */
  successIcon?: string;
  /** Classes for the error message under the field. */
  errorMessage?: string;
};

export type InputSize = "xs" | "sm" | "md" | "lg";

const INPUT_SIZE_STYLE: Record<
  InputSize,
  {
    field: string;
    input: string;
    padLeftIcon: string;
    padLeftPlain: string;
    padRightIcon: string;
    padRightPlain: string;
    leftIcon: string;
    rightIcon: string;
    successIcon: string;
  }
> = {
  xs: {
    field: "h-7 rounded-md",
    input: "text-xs leading-4",
    padLeftIcon: "pl-7",
    padLeftPlain: "pl-2",
    padRightIcon: "pr-7",
    padRightPlain: "pr-2",
    leftIcon: "left-2 [&_svg]:h-3.5 [&_svg]:w-3.5",
    rightIcon: "[&_button]:size-7 [&_svg]:h-3.5 [&_svg]:w-3.5",
    successIcon: "right-2 h-3.5 w-3.5",
  },
  sm: {
    field: "h-8 rounded-md",
    input: "text-xs leading-5",
    padLeftIcon: "pl-8",
    padLeftPlain: "pl-2.5",
    padRightIcon: "pr-8",
    padRightPlain: "pr-2.5",
    leftIcon: "left-2.5 [&_svg]:h-3.5 [&_svg]:w-3.5",
    rightIcon: "[&_button]:size-8 [&_svg]:h-3.5 [&_svg]:w-3.5",
    successIcon: "right-2.5 h-4 w-4",
  },
  md: {
    field: "h-9 rounded-lg",
    input: "text-sm leading-5",
    padLeftIcon: "pl-9",
    padLeftPlain: "pl-3",
    padRightIcon: "pr-9",
    padRightPlain: "pr-3",
    leftIcon: "left-3 [&_svg]:h-4 [&_svg]:w-4",
    rightIcon: "[&_button]:size-9 [&_svg]:h-4 [&_svg]:w-4",
    successIcon: "right-3 h-4 w-4",
  },
  lg: {
    field: "h-10 rounded-lg",
    input: "text-sm leading-6",
    padLeftIcon: "pl-9",
    padLeftPlain: "pl-3.5",
    padRightIcon: "pr-9",
    padRightPlain: "pr-3.5",
    leftIcon: "left-3 [&_svg]:h-4 [&_svg]:w-4",
    rightIcon: "[&_button]:size-10 [&_svg]:h-4 [&_svg]:w-4",
    successIcon: "right-3 h-4 w-4",
  },
};

export interface InputProps extends Omit<
  InputHTMLAttributes<HTMLInputElement>,
  "value" | "defaultValue" | "onChange" | "size"
> {
  /** Compact height preset aligned with beUI Button/Select controls. Default: "sm" (32px). */
  size?: InputSize;
  /** Text shown above the field and tied to it as its label. */
  label?: string;
  /** The field text, for controlled use. */
  value?: string;
  /** The initial field text when uncontrolled. */
  defaultValue?: string;
  /** Called with the new text on every edit. */
  onChange?: (value: string) => void;
  /** Truthy error triggers a shake, red border and (if a string) a message. */
  error?: string | boolean;
  /** Reserve one message line so validation does not shift nearby content. */
  reserveErrorLine?: boolean;
  /** Shows a green check in place of `rightIcon`. */
  success?: boolean;
  /** Icon inside the field, before the text. */
  leftIcon?: ReactNode;
  /** Icon inside the field, after the text. Hidden while `success` is set. */
  rightIcon?: ReactNode;
  /** Classes merged onto the root element. */
  className?: string;
  /** Classes for the root, label, field, input, icons and error message. */
  classNames?: InputClassNames;
}

export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  {
    label,
    value: valueProp,
    defaultValue,
    onChange,
    onFocus,
    onBlur,
    error,
    reserveErrorLine = false,
    success,
    leftIcon,
    rightIcon,
    size = "sm",
    className,
    classNames,
    disabled,
    id: idProp,
    type,
    ...rest
  },
  ref,
) {
  const reactId = useId();
  const id = idProp ?? reactId;
  const reduce = useReducedMotion();

  const controlled = valueProp !== undefined;
  const [internal, setInternal] = useState(defaultValue ?? "");
  const value = controlled ? (valueProp ?? "") : internal;

  const [focused, setFocused] = useState(false);

  const fieldRef = useRef<HTMLDivElement>(null);

  const hasError = Boolean(error);
  const errorMessage = typeof error === "string" ? error : null;

  // Right edge shows the success check, otherwise the caller's right icon.
  const rightSlot = success ? null : rightIcon;
  const sz = INPUT_SIZE_STYLE[size];

  // Shake the field when an error appears.
  useEffect(() => {
    if (!fieldRef.current || reduce || !hasError) return;
    animate(
      fieldRef.current,
      { x: [0, -6, 6, -4, 4, -2, 0] },
      { duration: 0.45 },
    );
  }, [hasError, reduce]);

  const handleChange = (next: string) => {
    if (!controlled) setInternal(next);
    onChange?.(next);
  };

  return (
    <div
      className={cn("flex flex-col gap-1.5", className, classNames?.root)}
    >
      {label ? (
        <label
          htmlFor={id}
          className={cn(
            "px-1 text-sm font-medium text-foreground",
            classNames?.label,
          )}
        >
          {label}
        </label>
      ) : null}

      <div
        ref={fieldRef}
        data-state={
          hasError
            ? "error"
            : success
              ? "success"
              : focused
                ? "focused"
                : "idle"
        }
        className={cn(
          "relative overflow-hidden border bg-background/60 transition-colors duration-200",
          sz.field,
          "border-border",
          focused && !hasError && "border-foreground/40 ring-2 ring-ring/35",
          hasError && "border-destructive ring-2 ring-destructive/25",
          disabled && "opacity-60",
          classNames?.field,
        )}
      >
        {leftIcon ? (
          <span
            className={cn(
              "pointer-events-none absolute top-1/2 flex -translate-y-1/2 items-center text-muted-foreground",
              sz.leftIcon,
              classNames?.leftIcon,
            )}
          >
            {leftIcon}
          </span>
        ) : null}

        <input
          ref={ref}
          id={id}
          type={type}
          value={value}
          disabled={disabled}
          aria-invalid={hasError || undefined}
          aria-describedby={errorMessage ? `${id}-error` : undefined}
          {...rest}
          onChange={(e) => handleChange(e.target.value)}
          onFocus={(event) => {
            setFocused(true);
            onFocus?.(event);
          }}
          onBlur={(event) => {
            setFocused(false);
            onBlur?.(event);
          }}
          className={cn(
            "peer h-full w-full bg-transparent text-foreground caret-foreground outline-none",
            sz.input,
            "placeholder:text-muted-foreground/60",
            leftIcon ? sz.padLeftIcon : sz.padLeftPlain,
            rightSlot || success ? sz.padRightIcon : sz.padRightPlain,
            disabled && "cursor-not-allowed",
            classNames?.input,
          )}
        />

        {success ? (
          <motion.svg
            viewBox="0 0 24 24"
            fill="none"
            className={cn(
              "absolute top-1/2 -translate-y-1/2 text-(--color-success)",
              sz.successIcon,
              classNames?.successIcon,
            )}
          >
            <motion.path
              d="M5 12.5l4.5 4.5L19 7.5"
              stroke="currentColor"
              strokeWidth={2.5}
              strokeLinecap="round"
              strokeLinejoin="round"
              initial={reduce ? { pathLength: 1 } : { pathLength: 0 }}
              animate={{ pathLength: 1 }}
              transition={{ duration: 0.35, ease: EASE_OUT }}
            />
          </motion.svg>
        ) : rightSlot ? (
          <span
            className={cn(
              "absolute right-0 top-0 flex h-full items-center text-muted-foreground [&_button]:grid [&_button]:place-items-center",
              sz.rightIcon,
              classNames?.rightIcon,
            )}
          >
            {rightSlot}
          </span>
        ) : null}
      </div>

      <div className={reserveErrorLine ? "min-h-4" : "contents"}>
        <AnimatePresence initial={false}>
          {errorMessage ? (
            <motion.p
              id={`${id}-error`}
              role="alert"
              initial={
                reduce
                  ? { opacity: 0 }
                  : { opacity: 0, y: -4, filter: "blur(4px)" }
              }
              animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
              exit={
                reduce
                  ? { opacity: 0 }
                  : { opacity: 0, y: -4, filter: "blur(4px)" }
              }
              transition={{ duration: 0.2 }}
              className={cn(
                "px-1 text-xs text-destructive",
                classNames?.errorMessage,
              )}
            >
              {errorMessage}
            </motion.p>
          ) : null}
        </AnimatePresence>
      </div>
    </div>
  );
});
