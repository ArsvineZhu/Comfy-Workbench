package desktop_test

import (
	"comfy-workbench/internal/contract"
	"comfy-workbench/internal/host"
	"comfy-workbench/internal/store"
	"comfy-workbench/internal/work"
	"context"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

type drainOrderModule struct {
	closerRan            *atomic.Bool
	closerRanBeforeDrain *atomic.Bool
	jobStarted           chan struct{}
}

func (m *drainOrderModule) SchemaFragments() []store.Fragment { return nil }

func (m *drainOrderModule) Wire(rt *host.Runtime) error {
	rt.AddCloser(func(context.Context) error {
		m.closerRan.Store(true)
		return nil
	})
	rt.Work.RegisterJob(work.JobKind{
		Name:   "test.shutdown.drain",
		Domain: contract.DomainLocalCPU,
		Run: func(ctx context.Context, _ *work.Job) (any, error) {
			close(m.jobStarted)
			<-ctx.Done()
			if m.closerRan.Load() {
				m.closerRanBeforeDrain.Store(true)
			}
			return nil, ctx.Err()
		},
	})
	return nil
}

func TestHostShutdownDrainsJobsBeforeClosersAndPopulatesUITuning(t *testing.T) {
	ctx := context.Background()
	dataDir := filepath.Join(t.TempDir(), "host-drain")
	var closerRan, closerRanBeforeDrain atomic.Bool
	mod := &drainOrderModule{
		closerRan:            &closerRan,
		closerRanBeforeDrain: &closerRanBeforeDrain,
		jobStarted:           make(chan struct{}),
	}

	h, err := host.Start(ctx, host.Options{
		DataDir:          dataDir,
		EphemeralSecrets: true,
		Modules:          []host.DomainModule{mod},
	})
	mustOKf(t, err, "host.Start: %v", err)

	st, err := h.Status(ctx)
	mustOKf(t, err, "h.Status: %v", err)
	tun := h.Config().Tuning()
	failIf(t, st.UITuning == nil, "expected st.UITuning populated on Host.Status")
	failIf(t, st.UITuning.PaletteIntervalMs != int(tun.Studio.Preview.PaletteInterval.Milliseconds()) ||
		st.UITuning.SampleSide != tun.Studio.Preview.SampleSide ||
		st.UITuning.HueFamilies != tun.Studio.Preview.HueFamilies ||
		st.UITuning.PreviewMaxColors != tun.Studio.Preview.MaxColors ||
		st.UITuning.JobLogMaxLines != tun.Ui.JobLog.MaxLines ||
		st.UITuning.SubjectCanvasMaxPreviewPx != tun.Ui.SubjectCanvas.MaxPreviewDim ||
		st.UITuning.LoraGroupChipLimit != tun.Ui.Lora.GroupChipLimit ||
		st.UITuning.LoraFlatChipLimit != tun.Ui.Lora.FlatChipLimit,
		"st.UITuning mismatch: %+v", st.UITuning)

	jobID, err := h.Work().Enqueue(ctx, nil, work.EnqueueReq{
		Kind:  "test.shutdown.drain",
		Label: "Drain Order Verification",
	})
	mustOKf(t, err, "Enqueue: %v", err)

	select {
	case <-mod.jobStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for job to enter Running state")
	}

	mustDoFmt(t, h.Shutdown(ctx), "h.Shutdown: %v")
	failIf(t, !closerRan.Load(), "expected runtime closer to run during Shutdown")
	failIf(t, closerRanBeforeDrain.Load(), "expected Work().Shutdown to drain active jobs BEFORE running rt.closers")

	h2, err := host.Start(ctx, host.Options{
		DataDir:          dataDir,
		EphemeralSecrets: true,
		Modules:          []host.DomainModule{},
	})
	mustOKf(t, err, "host.Start reopen: %v", err)
	defer func() { _ = h2.Shutdown(ctx) }()

	jv, err := h2.Work().View(ctx, jobID)
	mustOKf(t, err, "View drained job: %v", err)
	failIf(t, jv.Status != contract.JobInterrupted, "expected active job persisted as interrupted on Host.Shutdown, got status=%s err=%+v", jv.Status, jv.Error)
}
