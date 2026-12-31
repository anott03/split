"use client";

import {
	useEffect,
	useMemo,
	useState,
	type ChangeEvent,
	type ReactElement,
} from "react";
import { useRouter } from "next/navigation";
import { Controller, useForm, useWatch } from "react-hook-form";
import { standardSchemaResolver } from "@hookform/resolvers/standard-schema";
import { format } from "date-fns";
import { CalendarIcon, Pencil, Plus } from "lucide-react";
import { toast } from "sonner";
import { Schema } from "effect";

import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import { Checkbox } from "@/components/ui/checkbox";
import {
	Dialog,
	DialogClose,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
	DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
	Popover,
	PopoverContent,
	PopoverTrigger,
} from "@/components/ui/popover";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import {
	createExpenseAction,
	updateExpenseAction,
} from "@/lib/expenses-actions";
import { runAction } from "@/lib/run-action";
import { showUndoToast } from "@/lib/undo-toast";
import type { ExpenseRow, UserSummary } from "@/lib/expenses";
import {
	distributeEqually,
	distributeProportionally,
	formatCents,
	parseDollarsToCents,
} from "@/lib/format";
import { cn } from "@/lib/utils";

// Client-side form schema. The participants field is the source of truth
// for who is included in the split; the manualSplits map carries the
// user-entered cent values only when mode === "manual".
const formSchema = Schema.Struct({
	description: Schema.Trim.check(
		Schema.isMinLength(1, { message: "Description is required" }),
		Schema.isMaxLength(200),
	),
	amount: Schema.String.check(
		Schema.isMinLength(1, { message: "Amount is required" }),
		Schema.makeFilter((v) => {
			const cents = parseDollarsToCents(v);
			return (
				(cents !== null && cents !== 0) ||
				"Enter a non-zero dollar amount (negative for refunds)"
			);
		}),
	),
	transactionDate: Schema.Date.annotate({
		message: "Select a valid transaction date",
	}),
	paidByUserId: Schema.String.check(
		Schema.isMinLength(1, { message: "Select who paid" }),
	),
	participantIds: Schema.mutable(Schema.Array(Schema.String)).check(
		Schema.isMinLength(1, { message: "Select at least one participant" }),
	),
	mode: Schema.Literals(["equal", "manual"]),
	manualSplits: Schema.Record(Schema.String, Schema.String),
	includeTaxTip: Schema.Boolean,
	tax: Schema.String,
	tip: Schema.String,
}).check(
	Schema.makeFilter((value) => {
		const totalCents = parseDollarsToCents(value.amount);
		if (totalCents === null) return undefined;

		if (value.mode !== "manual") return undefined;

		// Refunds use negative totals; every share (and tax/tip) must carry the
		// same sign so a refund can only reduce what people owe the payer.
		const sign = Math.sign(totalCents);
		const sameSign = sign < 0 ? "negative" : "positive";

		let sum = 0;
		if (value.includeTaxTip) {
			for (const field of ["tax", "tip"] as const) {
				const cents = parseOptionalCents(value[field]);
				if (cents === null || cents * sign < 0) {
					return {
						path: [field],
						issue: `Enter a ${sameSign} amount or leave blank`,
					};
				}
				sum += cents;
			}
		}

		for (const userId of value.participantIds) {
			const raw = value.manualSplits[userId] ?? "";
			const cents = parseDollarsToCents(raw);
			if (cents === null || Math.sign(cents) !== sign) {
				return {
					path: ["manualSplits", userId],
					issue: `Enter a ${sameSign} amount`,
				};
			}
			sum += cents;
		}
		if (sum !== totalCents) {
			return {
				path: ["manualSplits"],
				issue: `Splits sum to ${formatCents(sum)} but total is ${formatCents(totalCents)}`,
			};
		}
		return undefined;
	}),
);

function parseOptionalCents(value: string): number | null {
	return value.trim() === "" ? 0 : parseDollarsToCents(value);
}

// Preview only counts values whose sign matches the total; anything else is
// flagged by the form schema and contributes nothing to the running total.
function centsMatchingSign(cents: number | null, sign: number): number {
	return cents !== null && Math.sign(cents) === sign ? cents : 0;
}

const formStandardSchema = Schema.toStandardSchemaV1(formSchema);

type FormValues = typeof formSchema.Type;

type Props = {
	users: UserSummary[];
	currentUserId?: string;
	groupId: string;
	expense?: ExpenseRow;
	trigger: ReactElement;
};

function dollarsFromCents(cents: number): string {
	return (cents / 100).toFixed(2);
}

function isValidDate(date: Date | undefined): date is Date {
	return date instanceof Date && !Number.isNaN(date.getTime());
}

function timeInputValue(date: Date | undefined): string {
	if (!isValidDate(date)) return "";
	return `${date.getHours().toString().padStart(2, "0")}:${date
		.getMinutes()
		.toString()
		.padStart(2, "0")}`;
}

function DateTimePicker({
	value,
	onChange,
	invalid,
}: {
	value: Date | undefined;
	onChange: (date: Date) => void;
	invalid?: boolean;
}) {
	const [open, setOpen] = useState(false);
	const selected = isValidDate(value) ? value : undefined;

	function handleDateSelect(date: Date | undefined) {
		if (!date) return;
		const timeSource = selected ?? new Date();
		const next = new Date(date);
		next.setHours(timeSource.getHours(), timeSource.getMinutes(), 0, 0);
		onChange(next);
		setOpen(false);
	}

	function handleTimeChange(event: ChangeEvent<HTMLInputElement>) {
		const [hours, minutes] = event.currentTarget.value.split(":").map(Number);
		if (!Number.isFinite(hours) || !Number.isFinite(minutes)) return;
		const next = new Date(selected ?? new Date());
		next.setHours(hours, minutes, 0, 0);
		onChange(next);
	}

	return (
		<div className="grid gap-2 sm:grid-cols-[1fr_7rem]">
			<Popover open={open} onOpenChange={setOpen}>
				<PopoverTrigger
					render={
						<Button
							variant="outline"
							data-empty={!selected}
							aria-invalid={invalid}
							className="w-full justify-start text-left font-normal data-[empty=true]:text-muted-foreground"
						/>
					}
				>
					<CalendarIcon />
					{selected ? format(selected, "PPP") : <span>Pick a date</span>}
				</PopoverTrigger>
				<PopoverContent align="start" className="w-auto p-0">
					<Calendar
						mode="single"
						selected={selected}
						onSelect={handleDateSelect}
					/>
				</PopoverContent>
			</Popover>
			<Input
				type="time"
				aria-label="transaction time"
				aria-invalid={invalid}
				value={timeInputValue(selected)}
				onChange={handleTimeChange}
				className="w-full font-mono"
			/>
		</div>
	);
}

function ExpenseDialog({
	users,
	currentUserId,
	groupId,
	expense,
	trigger,
}: Props) {
	const router = useRouter();
	const [open, setOpen] = useState(false);
	const isEditing = !!expense;

	function getDefaultValues(): FormValues {
		if (expense) {
			return {
				description: expense.description,
				amount: dollarsFromCents(expense.amountCents),
				transactionDate: new Date(expense.createdAt),
				paidByUserId: expense.paidBy.id,
				participantIds: expense.splits.map((split) => split.user.id),
				mode: "manual",
				manualSplits: Object.fromEntries(
					expense.splits.map((split) => [
						split.user.id,
						dollarsFromCents(split.amountCents),
					]),
				),
				includeTaxTip: false,
				tax: "",
				tip: "",
			};
		}

		return {
			description: "",
			amount: "",
			transactionDate: new Date(),
			paidByUserId: currentUserId ?? users[0]?.id ?? "",
			participantIds: [],
			mode: "equal",
			manualSplits: {},
			includeTaxTip: false,
			tax: "",
			tip: "",
		};
	}

	const form = useForm<FormValues>({
		resolver: standardSchemaResolver(formStandardSchema),
		defaultValues: getDefaultValues(),
		mode: "onChange",
	});

	const {
		control,
		handleSubmit,
		register,
		reset,
		setValue,
		formState: { errors, isSubmitting },
	} = form;

	const amount = useWatch({ control, name: "amount" });
	const participantIds = useWatch({ control, name: "participantIds" });
	const mode = useWatch({ control, name: "mode" });
	const manualSplits = useWatch({ control, name: "manualSplits" });
	const includeTaxTip = useWatch({ control, name: "includeTaxTip" });
	const tax = useWatch({ control, name: "tax" });
	const tip = useWatch({ control, name: "tip" });

	const totalCents = parseDollarsToCents(amount ?? "") ?? 0;
	const totalSign = Math.sign(totalCents);
	const dialogTitle = isEditing ? "edit expense" : "new expense";

	// Compute equal split for participants (deterministic by sort of user IDs
	// so the cent remainder lands on the same participant across renders).
	const equalSplitMap = useMemo(() => {
		const sorted = [...participantIds].sort();
		const cents = distributeEqually(totalCents, sorted.length);
		const map: Record<string, number> = {};
		sorted.forEach((id, idx) => {
			map[id] = cents[idx] ?? 0;
		});
		return map;
	}, [participantIds, totalCents]);

	// When switching to manual mode (or the participant set changes while in
	// manual mode), seed the manual fields from the equal split so the user
	// has a starting point.
	useEffect(() => {
		if (mode !== "manual") return;
		const current = manualSplits ?? {};
		const next: Record<string, string> = {};
		let changed = false;
		for (const id of participantIds) {
			const existing = current[id];
			if (existing && existing.length > 0) {
				next[id] = existing;
			} else {
				const cents = equalSplitMap[id] ?? 0;
				next[id] = (cents / 100).toFixed(2);
				changed = true;
			}
		}
		// Drop entries for users no longer participating.
		const droppedKeys = Object.keys(current).filter(
			(k) => !participantIds.includes(k),
		);
		if (droppedKeys.length > 0) changed = true;

		if (changed) {
			setValue("manualSplits", next, { shouldValidate: true });
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [mode, participantIds, equalSplitMap]);

	const taxTipActive = mode === "manual" && includeTaxTip;
	const extrasCents = taxTipActive
		? centsMatchingSign(parseOptionalCents(tax ?? ""), totalSign) +
			centsMatchingSign(parseOptionalCents(tip ?? ""), totalSign)
		: 0;

	const manualSplitMap = useMemo(() => {
		const subtotals = participantIds.map((id) =>
			centsMatchingSign(
				parseDollarsToCents(manualSplits?.[id] ?? ""),
				totalSign,
			),
		);
		const extras = distributeProportionally(
			extrasCents,
			subtotals.map(Math.abs),
		);
		const map: Record<string, number> = {};
		participantIds.forEach((id, idx) => {
			map[id] = (subtotals[idx] ?? 0) + (extras[idx] ?? 0);
		});
		return map;
	}, [participantIds, manualSplits, extrasCents, totalSign]);

	const splitMap = mode === "equal" ? equalSplitMap : manualSplitMap;
	const runningSumCents = participantIds.reduce(
		(acc, id) => acc + (splitMap[id] ?? 0),
		0,
	);

	const sumMatches = runningSumCents === totalCents && totalCents !== 0;

	async function onSubmit(values: FormValues) {
		const amountCents = parseDollarsToCents(values.amount);
		if (amountCents === null || amountCents === 0) {
			toast.error("Invalid amount");
			return;
		}

		const splits = values.participantIds.map((userId) => ({
			userId,
			amountCents: splitMap[userId] ?? 0,
		}));

		const payload = {
			groupId,
			description: values.description,
			amountCents,
			transactionDate: values.transactionDate.toISOString(),
			paidByUserId: values.paidByUserId,
			splits,
		};
		const result = await runAction(() =>
			isEditing
				? updateExpenseAction({ id: expense.id, ...payload })
				: createExpenseAction(payload),
		);

		if (!result.ok) {
			toast.error(result.error);
			return;
		}

		showUndoToast({
			message: isEditing ? "Expense updated" : "Expense added",
			groupId,
			historyEntryId: result.data?.historyEntryId,
			onUndone: () => router.refresh(),
		});
		reset(getDefaultValues());
		setOpen(false);
		router.refresh();
	}

	function handleOpenChange(next: boolean) {
		setOpen(next);
		reset(getDefaultValues());
	}

	return (
		<Dialog open={open} onOpenChange={handleOpenChange}>
			<DialogTrigger render={trigger} />
			<DialogContent className="sm:max-w-md">
				<DialogHeader>
					<DialogTitle>{dialogTitle}</DialogTitle>
					<DialogDescription>
						{isEditing
							? "Update the transaction details and split."
							: "Record a shared cost. Payer is independent from participants."}
					</DialogDescription>
				</DialogHeader>

				<form
					onSubmit={handleSubmit(onSubmit)}
					className="flex flex-col gap-4"
				>
					<div className="flex flex-col gap-1.5">
						<Label htmlFor="description">description</Label>
						<Input
							id="description"
							placeholder="groceries at safeway"
							{...register("description")}
							aria-invalid={!!errors.description}
						/>
						{errors.description ? (
							<p className="text-xs text-destructive">
								{errors.description.message}
							</p>
						) : null}
					</div>

					<div className="flex flex-col gap-1.5">
						<Label htmlFor="amount">total amount</Label>
						<div className="relative">
							<span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground text-sm">
								$
							</span>
							<Input
								id="amount"
								inputMode="decimal"
								placeholder="0.00"
								className="pl-6"
								{...register("amount")}
								aria-invalid={!!errors.amount}
							/>
						</div>
						{errors.amount ? (
							<p className="text-xs text-destructive">
								{errors.amount.message}
							</p>
						) : (
							<p className="text-xs text-muted-foreground">
								Use a negative amount for refunds or discounts.
							</p>
						)}
					</div>

					<div className="flex flex-col gap-1.5">
						<Label>transaction date</Label>
						<Controller
							control={control}
							name="transactionDate"
							render={({ field }) => (
								<DateTimePicker
									value={field.value}
									onChange={field.onChange}
									invalid={!!errors.transactionDate}
								/>
							)}
						/>
						{errors.transactionDate ? (
							<p className="text-xs text-destructive">
								{errors.transactionDate.message}
							</p>
						) : (
							<p className="text-xs text-muted-foreground">
								Use this for expenses paid in the past.
							</p>
						)}
					</div>

					<div className="flex flex-col gap-1.5">
						<Label>paid by</Label>
						<Controller
							control={control}
							name="paidByUserId"
							render={({ field }) => (
								<Select
									items={Object.fromEntries(
										users.map((u) => [u.id, u.name]),
									)}
									value={field.value}
									onValueChange={(value) =>
										field.onChange(value as string)
									}
								>
									<SelectTrigger className="w-full">
										<SelectValue placeholder="Select payer" />
									</SelectTrigger>
									<SelectContent>
										{users.map((u) => (
											<SelectItem key={u.id} value={u.id}>
												{u.name}
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							)}
						/>
					</div>

					<div className="flex flex-col gap-2">
						<Label>shared with</Label>
						<Controller
							control={control}
							name="participantIds"
							render={({ field }) => (
								<div className="flex flex-col gap-2">
									{users.map((u) => {
										const checked = field.value.includes(u.id);
										return (
											<label
												key={u.id}
												className="flex items-center gap-2 text-sm"
											>
												<Checkbox
													checked={checked}
													onCheckedChange={(isChecked) => {
														if (isChecked) {
															field.onChange([
																...field.value,
																u.id,
															]);
														} else {
															field.onChange(
																field.value.filter(
																	(id) => id !== u.id,
																),
															);
														}
													}}
												/>
												<span>{u.name}</span>
											</label>
										);
									})}
								</div>
							)}
						/>
						{errors.participantIds ? (
							<p className="text-xs text-destructive">
								{errors.participantIds.message}
							</p>
						) : null}
					</div>

					{participantIds.length > 0 ? (
						<div className="flex flex-col gap-2">
							<Label>split</Label>
							<Controller
								control={control}
								name="mode"
								render={({ field }) => (
									<RadioGroup
										value={field.value}
										onValueChange={(value) =>
											field.onChange(value as "equal" | "manual")
										}
										className="flex flex-row gap-4"
									>
										<label className="flex items-center gap-2 text-sm">
											<RadioGroupItem value="equal" />
											<span>equal</span>
										</label>
										<label className="flex items-center gap-2 text-sm">
											<RadioGroupItem value="manual" />
											<span>manual</span>
										</label>
									</RadioGroup>
								)}
							/>

							<div className="flex flex-col gap-1.5 rounded-lg border border-border bg-muted/30 p-3">
								{participantIds.map((id) => {
									const u = users.find((x) => x.id === id);
									if (!u) return null;
									return (
										<div
											key={id}
											className="flex items-center justify-between gap-2 text-sm"
										>
											<span className="text-muted-foreground">
												{u.name}
											</span>
											{mode === "equal" ? (
												<span className="font-mono tabular-nums">
													{formatCents(equalSplitMap[id] ?? 0)}
												</span>
											) : (
												<div className="flex items-center gap-2">
												{taxTipActive ? (
													<span className="font-mono text-xs tabular-nums text-muted-foreground">
														{formatCents(manualSplitMap[id] ?? 0)}
													</span>
												) : null}
												<div className="relative w-28">
													<span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground text-xs">
														$
													</span>
													<Input
														inputMode="decimal"
														className="pl-5 h-7 text-right"
														value={manualSplits?.[id] ?? ""}
														onChange={(e) =>
															setValue(
																`manualSplits.${id}`,
																e.target.value,
																{ shouldValidate: true },
															)
														}
													/>
												</div>
												</div>
											)}
										</div>
									);
								})}

								{mode === "manual" ? (
									<div className="mt-1 flex flex-col gap-1.5 border-t border-border/60 pt-2">
										<Controller
											control={control}
											name="includeTaxTip"
											render={({ field }) => (
												<label className="flex items-center gap-2 text-xs">
													<Checkbox
														checked={field.value}
														onCheckedChange={(checked) => {
															field.onChange(checked);
															void form.trigger();
														}}
													/>
													<span>split tax + tip proportionally</span>
												</label>
											)}
										/>
										{includeTaxTip ? (
											<>
												<p className="text-xs text-muted-foreground">
													Enter each person's pre-tax subtotal above.
												</p>
												{(["tax", "tip"] as const).map((field) => (
													<div
														key={field}
														className="flex items-center justify-between gap-2 text-sm"
													>
														<span className="text-muted-foreground">{field}</span>
														<div className="relative w-28">
															<span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground text-xs">
																$
															</span>
															<Input
																inputMode="decimal"
																placeholder="0.00"
																className="pl-5 h-7 text-right"
																aria-invalid={!!errors[field]}
																{...register(field, {
																	onChange: () => void form.trigger(),
																})}
															/>
														</div>
													</div>
												))}
											</>
										) : null}
									</div>
								) : null}

								<div className="mt-1 flex items-center justify-between border-t border-border/60 pt-2 text-xs">
									<span className="text-muted-foreground">running total</span>
									<span
										className={
											sumMatches
												? "font-mono tabular-nums text-emerald-600 dark:text-emerald-400"
												: "font-mono tabular-nums text-destructive"
										}
									>
										{formatCents(runningSumCents)} / {formatCents(totalCents)}
									</span>
								</div>
							</div>
							{errors.manualSplits &&
							typeof errors.manualSplits.message === "string" ? (
								<p className="text-xs text-destructive">
									{errors.manualSplits.message}
								</p>
							) : null}
						</div>
					) : null}

					<DialogFooter>
						<DialogClose render={<Button variant="outline" />}>
							cancel
						</DialogClose>
						<Button type="submit" disabled={isSubmitting || !sumMatches}>
							{isSubmitting
								? "saving..."
								: isEditing
									? "save changes"
									: "add expense"}
						</Button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

export function NewExpenseDialog(props: Omit<Props, "trigger" | "expense">) {
	return (
		<ExpenseDialog
			{...props}
			trigger={
				<Button size="sm">
					<Plus />
					new expense
				</Button>
			}
		/>
	);
}

export function EditExpenseDialog({
	users,
	groupId,
	expense,
}: {
	users: UserSummary[];
	groupId: string;
	expense: ExpenseRow;
}) {
	return (
		<ExpenseDialog
			users={users}
			groupId={groupId}
			expense={expense}
			trigger={
				<Button
					variant="ghost"
					size="icon-sm"
					aria-label="edit expense"
					className={cn("text-muted-foreground hover:text-foreground")}
				>
					<Pencil />
				</Button>
			}
		/>
	);
}
